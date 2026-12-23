#!/usr/bin/env bash
#
# host-diagnostics-remote.sh: the diagnostic toolkit for a deployed footbag
# host, staging or production. It is the remote half of
# scripts/host-diagnostics.sh, which streams it into one root shell on the host
# over the pinned connection, with the subcommand and its arguments on the
# stream, and brings the output back:
#
#   bash scripts/host-diagnostics.sh --target staging help
#   bash scripts/host-diagnostics.sh --target production outbox <recipient-email>
#   bash scripts/host-diagnostics.sh --target staging worker-logs 60
#
# Read-only by default. The only state-changing operation is `force-tick`,
# which must be invoked explicitly with `-y` and refuses any host but staging.
# Every subcommand but `help` refuses a host whose recorded FOOTBAG_ENV is not
# staging or production.
#
# It is never copied to a host and run there by hand: that needs an
# interactive sudo prompt, and a privileged remote step in this tree never
# drives one.
#
# Requires: sudo docker, node inside the web container (already present),
# and outbound AWS credentials for the aws-* subcommands (already present via
# /root/.aws on staging).
#
# argv-leak rule: a value read from /srv/footbag/env, typed by the operator, or
# from another sensitive source never goes on a command line, which every user
# on the host can read. Into a `compose exec -T web sh -c '...'`, pipe it to
# stdin and rebind it inside the container's shell (e.g.
# `printf '%s' "$val" | compose exec -T web sh -c 'v=$(cat); cmd "$v"'`); into
# a node script, pass it with node_with or node_masked. Never inline it into the
# `sh -c` string, and never pass it as `compose exec -e NAME=value`. This
# matches the SUDO_PASS cat-pipe pattern of the deploy's remote halves,
# scripts/internal/deploy-code-remote.sh and deploy-rebuild-remote.sh.
#
# Closing report: every problem a subcommand meets (a tool that failed, a check
# that found something an operator must act on) is printed as one marked line
# and counted, so the caller lists it in its own closing report and the run
# exits 1 rather than ending on a listing that hid it. A subcommand that answers
# a question with its exit (3 for "not proved", 2 for a usage error) still exits
# with that answer.
#
# ----------------------------------------------------------------------------

set -euo pipefail

# The reporting functions and the log masking (redact_tokens). Through
# scripts/host-diagnostics.sh they arrive on the stream ahead of this body; run
# from a checkout, as the test suite does, they are read from the libraries in
# that checkout.
for _diag_need in crr_finish:closing-report-remote.sh redact_tokens:log-redaction-remote.sh; do
  declare -F "${_diag_need%%:*}" >/dev/null && continue
  _diag_lib="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" && pwd)/../lib/${_diag_need#*:}"
  if [[ -r "$_diag_lib" ]]; then
    # shellcheck source=/dev/null # one of the two libraries named above
    source "$_diag_lib"
  else
    echo "ERROR: cannot read ${_diag_lib}; run this through scripts/host-diagnostics.sh. Nothing was run." >&2
    exit 1
  fi
done
unset _diag_need _diag_lib

# Every scratch file goes in one directory, removed on any exit, so an operator
# interrupting a read leaves nothing behind on the host.
DIAG_TMP="$(mktemp -d)"
trap 'rm -rf "$DIAG_TMP"' EXIT
trap 'rm -rf "$DIAG_TMP"; exit 130' INT TERM HUP

# checked <crr_error|crr_warn> <label> -- <command...>
# Runs a command with its output shown as it runs, and records a failure with
# the tool's last line of stderr. crr_error where the command is the
# subcommand's own subject (the health endpoint, nginx's configuration), crr_warn
# where it is a supporting read beside the listing. Always returns 0: the record
# is the verdict, and the listing goes on.
checked() {
  local kind="$1" label="$2" errf rc=0 last
  shift 2
  [[ "${1:-}" == "--" ]] && shift
  errf="$(mktemp "${DIAG_TMP}/err.XXXXXX")"
  "$@" 2>"$errf" || rc=$?
  cat "$errf" >&2
  if (( rc != 0 )); then
    last="$(grep -v '^[[:space:]]*$' "$errf" | tail -n 1 || [[ $? == 1 ]])"
    "$kind" "${label}: exit ${rc}: ${last:-its output above says why}"
  fi
  rm -f "$errf"
  return 0
}

# line_count <value> <label>: prints the value when it is a whole number from 1
# to 5000, the most any log read shows; otherwise marks a usage error.
line_count() {
  if [[ "$1" =~ ^[0-9]{1,4}$ ]] && (( 10#$1 >= 1 && 10#$1 <= 5000 )); then
    printf '%d' "$((10#$1))"
  else
    crr_error "$2: the line count must be a whole number from 1 to 5000 (got '$1')"
    return 2
  fi
}

# compose_logs_redacted <compose logs args...>: the service logs, tokens withheld.
compose_logs_redacted() { compose logs "$@" 2>&1 | redact_tokens; }

# Everything below reads the LIVE install, /srv/footbag, which is where the
# deploy promotes a release to and where it composes the running stack from.
#
# It deliberately does not read anyone's upload directory. That directory
# lives in the connecting account's own home and is therefore a different path
# for every connecting account, so a literal one names whichever account it was
# written for: on any other account's run it is either missing, or it is somebody
# else's staging copy of whatever they last uploaded. Diagnostics that read a
# different definition from the one the host is running are worse than no
# diagnostics, because they answer confidently.
LIVE_DIR='/srv/footbag'
ENV_FILE="${LIVE_DIR}/env"
COMPOSE_BASE="${LIVE_DIR}/docker/docker-compose.yml"
COMPOSE_PROD="${LIVE_DIR}/docker/docker-compose.prod.yml"
DB_HOST_PATH="${LIVE_DIR}/db/footbag.db"

compose() {
  sudo docker compose --env-file "$ENV_FILE" -f "$COMPOSE_BASE" -f "$COMPOSE_PROD" "$@"
}

node_run() { compose exec -T web node; }

# A member's email address is shown as its first letter and its domain wherever
# a diagnostic prints one: enough to tell rows apart and to see a provider
# pattern, without putting whole addresses into a terminal's scrollback, a
# pasted log or a captured session. Lookups still match on the full value typed.
MASK_EMAIL_JS='const maskEmail = (e) => { if (typeof e !== "string") return e; const at = e.lastIndexOf("@"); return at > 0 ? e[0] + "***" + e.slice(at) : "***"; };
const maskRows = (rows) => rows.map((r) => { const o = { ...r }; for (const c of ["recipient_email", "login_email", "login_email_normalized"]) if (c in o) o[c] = maskEmail(o[c]); return o; });'

# js_env NAME=value...
# One JavaScript line per value, setting process.env.NAME inside node, for
# printing ahead of a script piped to it. An operator's value (a member's email,
# an id) reaches the container on stdin this way, never as `compose exec -e`,
# which would put it on the command line of a host process every user can read.
# The value crosses as base64, so no character in it can end the string or run
# as code, and base64 reads it from a pipe rather than from its own arguments.
js_env() {
  local kv name
  for kv in "$@"; do
    name="${kv%%=*}"
    [[ "$name" =~ ^[A-Z_]+$ && "$kv" == *=* ]] || { echo "js_env: bad pair '${name}'" >&2; return 2; }
    printf "process.env.%s = Buffer.from('%s', 'base64').toString('utf8');\n" \
      "$name" "$(printf '%s' "${kv#*=}" | base64 -w0)"
  done
}

# node_run with the given NAME=value pairs set in its environment first.
node_with() { { js_env "$@"; cat; } | node_run; }

# node_with, with maskEmail and maskRows also defined ahead of the script.
node_masked() { { js_env "$@"; printf '%s\n' "$MASK_EMAIL_JS"; cat; } | node_run; }

# The same mask for an address the script prints itself; anything that is not
# an address (a slug) is printed as it is.
mask_email() {
  if [[ "$1" == ?*@* ]]; then printf '%s***@%s' "${1:0:1}" "${1##*@}"; else printf '%s' "$1"; fi
}

banner() { printf '\n== %s\n' "$*"; }

confirm() {
  local prompt="$1"
  # The answer comes from the terminal, never stdin. A redirected or piped stdin
  # would answer on the operator's behalf with whatever happens to be on it, and
  # the actions behind this prompt restart containers and touch a live host. No
  # terminal means no confirmation, which is a refusal rather than a default yes.
  local ans=""
  read -r -p "$prompt [y/N] " ans < /dev/tty || return 1
  [[ "$ans" == "y" || "$ans" == "Y" ]]
}

# ---------------- Runtime state ----------------

cmd_status() {
  banner "docker compose ps"
  compose ps
}

# Every container of the stack, exited ones included, with the exit code and
# the engine's own error: `ps` lists only running containers, so a container
# that failed to start, which is the one being diagnosed, would be missing. The
# kernel's kill for memory, the restart count and the healthcheck's verdict tell
# a container that keeps dying from one that is only up. A container with no
# healthcheck has no Health at all, so it is asked for only where there is one.
cmd_containers() {
  banner "compose containers: name, state, health, restarts, exit code, killed for memory, error"
  local ids
  ids="$(compose ps -a -q)"
  if [[ -z "$ids" ]]; then
    echo "(no containers in this compose project)"
    return 0
  fi
  # shellcheck disable=SC2086 # one container id per word
  sudo docker inspect --format \
    '{{.Name}}  state={{.State.Status}}  health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}  restarts={{.RestartCount}}  exit={{.State.ExitCode}}  oom-killed={{.State.OOMKilled}}  error={{.State.Error}}' $ids
}

cmd_health() {
  banner "GET /health/live (inside web container)"
  checked crr_error "health: GET /health/live" -- \
    compose exec -T web sh -c 'wget -q -O- --timeout=3 http://localhost:3000/health/live && echo'
  banner "GET /health/ready"
  checked crr_error "health: GET /health/ready" -- \
    compose exec -T web sh -c 'wget -q -O- --timeout=3 http://localhost:3000/health/ready && echo'
}

cmd_time() {
  banner "Host UTC"; date -u
  banner "Container UTC"; compose exec -T web date -u
}

# A host clock out of step breaks Stripe's webhook signatures (five minutes of
# tolerance), sign-in tokens' expiry checks and every signed AWS request. The
# verdict is the system's own "synchronized" answer, not that a time daemon is
# installed or running: a running daemon with no reachable source keeps neither.
cmd_clock() {
  local synced
  banner "timedatectl"
  checked crr_error "clock: timedatectl" -- timedatectl
  # A failed read is already marked by the timedatectl call above.
  synced="$(timedatectl show -p NTPSynchronized --value 2>&1)" || synced=""
  if [[ "$synced" != "yes" ]]; then
    crr_error "clock: the host clock is not synchronized (NTPSynchronized=${synced:-unread}); resync-host-clock.sh reports and repairs it"
  fi
  if command -v chronyc >/dev/null 2>&1; then
    banner "chronyc tracking"
    checked crr_error "clock: chronyc tracking" -- chronyc tracking
    banner "chronyc sources -v"
    checked crr_warn "clock: chronyc sources" -- chronyc sources -v
  else
    crr_error "clock: chronyc is not installed, so nothing on this host keeps its clock in step"
  fi
  banner "Host UTC"; date -u
  banner "Container UTC"
  checked crr_warn "clock: the web container's clock" -- compose exec -T web date -u
}

cmd_git_sha() {
  banner "What is deployed"
  # The deploy records this itself, into the live install, and that record is
  # the only honest answer to the question. Reading a git tree instead answers a
  # different one: the deploy ships the working tree rather than a tagged
  # artifact, so uncommitted edits are part of what is running and a commit
  # alone does not describe it. The record carries the commit, how many paths
  # were uncommitted, and which. A git tree in somebody's upload directory
  # carries none of that, and belongs to whichever account deployed last.
  if [[ -r "${LIVE_DIR}/deployed-from" ]]; then
    cat "${LIVE_DIR}/deployed-from"
  else
    echo "(no deploy record at ${LIVE_DIR}/deployed-from; nothing has deployed"
    echo " to this host since that record was introduced)"
  fi
}

# ---------------- DB inspection ----------------

cmd_db_counts() {
  banner "DB row counts"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const one = (sql) => db.prepare(sql).get().c;
const many = (sql) => db.prepare(sql).all();
console.log('members                 :', one('SELECT COUNT(*) c FROM members'));
console.log('historical_persons      :', one('SELECT COUNT(*) c FROM historical_persons'));
console.log('legacy_members          :', one('SELECT COUNT(*) c FROM legacy_members'));
console.log('audit_entries           :', one('SELECT COUNT(*) c FROM audit_entries'));
console.log('outbox_emails by status :', many(`SELECT status, COUNT(*) c FROM outbox_emails GROUP BY status`));
JS
}

cmd_outbox() {
  local email="${1:-}"
  banner "outbox_emails${email:+ for $(mask_email "$email")}"
  node_masked EMAIL="$email" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const email = process.env.EMAIL || '';
const rows = email
  ? db.prepare(`SELECT id, recipient_email, status, retry_count, last_attempt_at, sent_at, substr(last_error,1,160) err, created_at FROM outbox_emails WHERE recipient_email = ? ORDER BY created_at DESC LIMIT 20`).all(email)
  : db.prepare(`SELECT id, recipient_email, status, retry_count, substr(last_error,1,80) err, created_at FROM outbox_emails ORDER BY created_at DESC LIMIT 20`).all();
console.log(maskRows(rows));
JS
}

cmd_outbox_pending() {
  banner "outbox_emails status='pending'"
  node_masked <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(maskRows(db.prepare(`SELECT id, recipient_email, scheduled_for, retry_count, last_attempt_at, created_at FROM outbox_emails WHERE status='pending' ORDER BY created_at ASC LIMIT 50`).all()));
JS
}

cmd_outbox_retrying() {
  banner "outbox_emails retry_count > 0 (not yet dead-lettered)"
  node_masked <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(maskRows(db.prepare(`SELECT id, recipient_email, status, retry_count, substr(last_error,1,160) err, last_attempt_at FROM outbox_emails WHERE retry_count > 0 AND status != 'dead_letter' ORDER BY last_attempt_at DESC LIMIT 50`).all()));
JS
}

cmd_dead_letter() {
  banner "outbox_emails status='dead_letter'"
  node_masked <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(maskRows(db.prepare(`SELECT id, recipient_email, retry_count, substr(last_error,1,200) err, last_attempt_at, created_at FROM outbox_emails WHERE status='dead_letter' ORDER BY last_attempt_at DESC LIMIT 50`).all()));
JS
}

cmd_member() {
  local key="${1:?usage: member <email|slug>}"
  banner "member lookup: $(mask_email "$key")"
  node_masked KEY="$key" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const key = process.env.KEY;
const rows = db.prepare(`SELECT id, slug, display_name, login_email, login_email_normalized, email_verified_at, created_at FROM members WHERE login_email_normalized = ? OR slug = ? LIMIT 5`).all(key.toLowerCase(), key);
console.log(maskRows(rows));
JS
}

cmd_config() {
  local key="${1:-}"
  banner "system_config_current${key:+ for config_key LIKE %$key%}"
  node_with KEY="$key" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const key = process.env.KEY || '';
const rows = key
  ? db.prepare(`SELECT config_key, value_json, effective_start_at FROM system_config_current WHERE config_key LIKE ? ORDER BY config_key`).all('%'+key+'%')
  : db.prepare(`SELECT config_key, value_json, effective_start_at FROM system_config_current ORDER BY config_key`).all();
console.log(rows);
JS
}

cmd_integrity() {
  banner "PRAGMA integrity_check (inside container)"
  # Anything but the single row "ok" is a damaged database, which the operator
  # must act on before anything else, so it fails the run rather than only
  # printing.
  checked crr_error "integrity: PRAGMA integrity_check" -- node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const result = db.pragma('integrity_check');
console.log(result);
if (!(result.length === 1 && result[0].integrity_check === 'ok')) {
  console.error(`integrity_check did not return ok: ${result.length} row(s), first ${JSON.stringify(result[0] ?? null)}`);
  process.exitCode = 1;
}
JS
}

# ---------------- Logs ----------------

# The services a log is read for.
LOG_SERVICES='web worker nginx image'

# services_without_container <service...>: prints the ones with no container,
# stopped or running. `docker compose logs` answers success with nothing in it
# for a service whose container is gone, which a failed start leaves behind,
# since the site service then takes its containers down.
services_without_container() {
  local have svc
  have="$(compose ps -a --format '{{.Service}}')" || return 1
  for svc in "$@"; do
    grep -qxF -- "$svc" <<<"$have" || printf '%s\n' "$svc"
  done
}

# not_proved_log <what is missing> <search-logs arguments>: an empty read is not
# a quiet service, and the lines already shipped off the host outlive it.
not_proved_log() {
  echo "NOT PROVED: $1. The lines already shipped are still there; on your workstation:"
  echo "  bash scripts/search-logs.sh --target ${HOST_ENV} $2"
}

# service_logs <label> <n> [service]: the last n lines of one service's logs, or
# of every service's, with account tokens withheld. Returns 3, "not proved",
# when a service has no container or no line came back.
service_logs() {
  local label="$1" n out="${DIAG_TMP}/service.log" rc=0 gone svc answer=0
  n="$(line_count "$2" "$label")" || return 2
  banner "${label} --tail=${n}"
  compose_logs_redacted ${3:+"$3"} --tail="$n" > "$out" || rc=$?
  cat "$out"
  if (( rc != 0 )); then
    crr_error "${label}: docker compose logs: exit ${rc}: $(grep -v '^[[:space:]]*$' "$out" | tail -n 1 || [[ $? == 1 ]])"
    return 0
  fi
  # shellcheck disable=SC2086 # one service per word
  if ! gone="$(services_without_container ${3:-$LOG_SERVICES})"; then
    crr_error "${label}: docker compose ps failed, so whether a container is missing was not read"
    return 0
  fi
  for svc in $gone; do
    not_proved_log "there is no ${svc} container on this host, so its log went with it" "--service ${svc}"
    answer=3
  done
  if [[ ! -s "$out" && -z "$gone" ]]; then
    not_proved_log "no line came back, though the container is there" "${3:+--service $3}${3:---problems}"
    answer=3
  fi
  return "$answer"
}
cmd_worker_logs() { service_logs "worker logs" "${1:-80}" worker; }
cmd_web_logs()    { service_logs "web logs" "${1:-80}" web; }
cmd_nginx_logs()  { service_logs "nginx logs" "${1:-80}" nginx; }
cmd_image_logs()  { service_logs "image logs" "${1:-80}" image; }
cmd_all_logs()    { service_logs "all logs" "${1:-80}"; }

# The application's own lines read `{"ts":...,"level":...,"msg":...`, in that
# order. One row per level and message: level, count, first time, last time,
# service, message. The coverage line for the service goes to the file named in
# `cov`. The message is printed as it was logged, and no other field is, since
# the fields differ line by line and can name a member.
LOG_PROBLEMS_AWK='
{ if ($0 == "") next; lines++ }
!/^\{"ts":"[^"]*","level":"[a-z]+","msg":"/ { other++; next }
{
  split($0, q, "\"")
  ts = q[4]; level = q[8]
  if (from == "" || ts < from) from = ts
  if (level != "warn" && level != "error") next
  msg = $0
  sub(/^\{"ts":"[^"]*","level":"[a-z]+","msg":"/, "", msg)
  match(msg, /^([^"\\]|\\.)*/)
  key = toupper(level) "\t" substr(msg, 1, RLENGTH)
  n[key]++
  if (!(key in first) || ts < first[key]) first[key] = ts
  if (ts > last[key]) last[key] = ts
}
END {
  for (key in n) {
    split(key, k, "\t")
    printf "%s\t%d\t%s\t%s\t%s\t%s\n", k[1], n[key], first[key], last[key], svc, k[2]
  }
  if (!lines) said = "no lines in this window"
  else if (from != "") said = lines " lines, the earliest at " from
  else said = lines " lines"
  if (other) said = said ", " other " line" (other == 1 ? "" : "s") " of other text not summed up; read them with a log subcommand"
  printf "  %s: %s\n", svc, said >> cov
}'

cmd_log_problems() {
  # Each kind of warning and error the application logged in the last hours,
  # once, with its count and first and last time. Only an error line raises an
  # alarm, so a warning that keeps repeating is noticed here or nowhere.
  local hours="$1" service log rows cov last rc unread=0 lines=0 gone
  if ! [[ "$hours" =~ ^[0-9]{1,3}$ ]] || (( 10#$hours < 1 || 10#$hours > 720 )); then
    crr_error "log-problems: the hours must be a whole number from 1 to 720 (got '${hours}')"
    return 2
  fi
  hours="$((10#$hours))"
  banner "warnings and errors logged in the last ${hours}h, one row per kind"
  rows="${DIAG_TMP}/log-problems.rows"
  cov="${DIAG_TMP}/log-problems.coverage"
  : > "$rows"
  : > "$cov"
  for service in web worker image; do
    log="${DIAG_TMP}/log-problems.${service}"
    rc=0
    compose_logs_redacted --no-color --no-log-prefix --since="${hours}h" "$service" > "$log" || rc=$?
    if (( rc != 0 )); then
      last="$(grep -v '^[[:space:]]*$' "$log" | tail -n 1 || [[ $? == 1 ]])"
      crr_error "log-problems: docker compose logs ${service}: ${last:-exit ${rc}, with no message}"
      printf '  %s: NOT READ\n' "$service" >> "$cov"
      unread=1
      continue
    fi
    [[ -s "$log" ]] && lines=1
    awk -v svc="$service" -v cov="$cov" "$LOG_PROBLEMS_AWK" "$log" >> "$rows"
  done
  if [[ -s "$rows" ]]; then
    printf '%-5s %6s  %-24s  %-24s  %-6s  %s\n' LEVEL COUNT FIRST LAST SOURCE MESSAGE
    LC_ALL=C sort -t $'\t' -k1,1 -k2,2nr -k5,5 -k6,6 "$rows" \
      | awk -F '\t' '{ printf "%-5s %6d  %-24s  %-24s  %-6s  %s\n", $1, $2, $3, $4, $5, $6 }'
  elif (( unread == 0 && lines )); then
    echo "No warning or error in the lines read."
  fi
  echo
  echo "What was read (a deploy starts each log again, so it can begin inside the window):"
  cat "$cov"
  (( unread == 0 )) || return 0
  if ! gone="$(services_without_container web worker image)"; then
    crr_error "log-problems: docker compose ps failed, so whether a container is missing was not read"
    return 0
  fi
  if [[ -n "$gone" ]]; then
    not_proved_log "there is no $(paste -sd, - <<<"$gone" | sed 's/,/, no /g') container on this host, so what it logged was not read" "--problems --hours ${hours}"
    return 3
  fi
  if (( ! lines )); then
    not_proved_log "no line came back from any container" "--problems --hours ${hours}"
    return 3
  fi
}

# The units an operator reads during an incident: the container monitor and
# crash-loop breaker, the backup and its weekly restore test, the burst monitor,
# the certificate renewal, the container engine and the login service. Any other
# unit is refused, so the read stays the one the runbook names rather than
# whatever was typed.
JOURNAL_UNITS='footbag-container-monitor.service footbag-backup.service footbag-backup.timer footbag-restore-test.service footbag-burst-monitor.service certbot-renew.service docker.service sshd.service'

# A command run through sudo is logged with its whole command line, which can
# carry anything typed after it, so those lines are counted and never printed.
WITHHOLD_SUDO_AWK='
/ sudo(\[[0-9]+\])?: / || /COMMAND=/ { held++; next }
{ print }
END { if (held) printf "(%d sudo line%s withheld)\n", held, held == 1 ? "" : "s" }'

journal_redacted() { journalctl --no-pager --output=short-iso -u "$1" -n "$2" 2>&1 | awk "$WITHHOLD_SUDO_AWK" | redact_tokens; }

cmd_journal() {
  local unit="${1:-}" n
  if [[ " ${JOURNAL_UNITS} " != *" ${unit} "* || -z "$unit" ]]; then
    crr_error "journal: name one of: ${JOURNAL_UNITS} (got '${unit}')"
    return 2
  fi
  n="$(line_count "${2:-100}" "journal ${unit}")" || return 2
  banner "journal ${unit} (last ${n})"
  checked crr_error "journal ${unit}: journalctl" -- journal_redacted "$unit" "$n"
}

# The processes the kernel killed for memory, over every boot the journal keeps.
# A container killed this way logs nothing itself, so its own log ends mid-work.
# Exit 3 when the journal holds no kernel line at all, which proves nothing.
cmd_oom_kills() {
  local n out="${DIAG_TMP}/kernel.log" found
  n="$(line_count "${1:-20}" "oom-kills")" || return 2
  banner "Out-of-memory kills in the kernel's journal (last ${n} lines)"
  if ! sudo journalctl --no-pager --output=short-iso _TRANSPORT=kernel > "$out" 2>&1; then
    crr_error "oom-kills: journalctl failed: $(tail -n 1 "$out")"
    return 0
  fi
  found="$(grep -E 'invoked oom-killer|oom-kill:|[Oo]ut of memory' "$out" | tail -n "$n" || [[ $? == 1 ]])"
  if [[ -n "$found" ]]; then
    printf '%s\n' "$found"
    return 0
  fi
  found="$(awk '/^[0-9]{4}-/ { print $1; exit }' "$out")"
  if [[ -z "$found" ]]; then
    echo "NOT PROVED: the journal holds no kernel line, so whether memory ran out cannot be read here."
    return 3
  fi
  echo "No out-of-memory kill recorded since ${found}, the earliest kernel line kept."
}

# ---------------- Host ----------------

cmd_mem()     { banner "free -h"; free -h; }

# Test seam: a file in /proc/meminfo's shape, in place of it.
MEMINFO="${FOOTBAG_DIAG_MEMINFO:-/proc/meminfo}"
if [[ "$MEMINFO" != /proc/meminfo ]]; then
  echo "SYNTHETIC: FOOTBAG_DIAG_MEMINFO='${MEMINFO}' -- these memory figures are not this host's." >&2
fi

# One /proc/meminfo figure in kB, empty when the line is absent. The key names
# carry no digits, so stripping everything but digits leaves the value.
meminfo_kb() {
  local line
  # grep exits 1 when the line is absent, which is an answer; an unreadable
  # /proc/meminfo is not, and ends the run with grep's own message.
  line=$(grep -m1 "^${1}:" "$MEMINFO" || [[ $? == 1 ]])
  [[ -n "$line" ]] || { printf ''; return; }
  printf '%s' "$line" | tr -dc '0-9'
}

# Where the host's RAM actually goes. The transcode admission gate compares
# MemAvailable against a floor, so a host that sits below its floor admits no
# encode at all, and the floor can only be chosen honestly against a full
# account of the consumers: the containers, the container runtime and system
# services, and any in-RAM compressed swap store, which holds real RAM that
# never appears as available. Swap is reported with priorities because which
# device takes a page first decides whether a spike lands on disk or in RAM.
#
# With --check it also judges a quiet host: at least a fifth of memory
# available, and no page swapped in or out over the samples. A figure it could
# not read is an error, never a pass.
cmd_memory_detail() {
  local check=0 paging=""
  case "${1:-}" in
    "") ;;
    --check) check=1 ;;
    *) echo "usage: memory-detail [--check]" >&2; exit 2 ;;
  esac
  banner "free -h"
  free -h

  banner "/proc/meminfo (the figures the admission floor is compared against)"
  grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|Shmem|SwapTotal|SwapFree):' "$MEMINFO"

  banner "Swap devices, in priority order (higher priority takes pages first)"
  # Reported as empty rather than silent: an operator reading this has to be
  # able to tell "no such device" from "the command printed nothing", and a
  # command that failed from either.
  local out
  if out=$(sudo swapon --show 2>&1); then
    if [[ -n "$out" ]]; then echo "$out"; else echo "(no swap devices)"; fi
  else
    echo "$out"
    crr_warn "memory-detail: swapon --show failed: ${out##*$'\n'}"
  fi

  banner "Compressed in-RAM swap store"
  if command -v zramctl >/dev/null 2>&1; then
    if out=$(sudo zramctl 2>&1); then
      if [[ -n "$out" ]]; then echo "$out"; else echo "(no zram devices)"; fi
    else
      echo "$out"
      crr_warn "memory-detail: zramctl failed: ${out##*$'\n'}"
    fi
  else
    echo "(zramctl not installed)"
  fi
  echo ""
  echo "Units:"
  if out=$(systemctl list-units --all --no-pager --no-legend '*zram*' 2>&1); then
    if [[ -n "$out" ]]; then echo "$out"; else echo "(no zram units)"; fi
  else
    echo "$out"
    crr_warn "memory-detail: systemctl list-units failed: ${out##*$'\n'}"
  fi
  echo ""
  echo "Generator configuration (decides whether it comes back after a reboot):"
  for f in /etc/systemd/zram-generator.conf /usr/lib/systemd/zram-generator.conf; do
    if [[ -f "$f" ]]; then
      echo "--- $f"
      cat "$f"
    else
      echo "--- $f (absent)"
    fi
  done

  banner "Paging and CPU over five seconds (vmstat 1 5; si/so above 0 is the host swapping, st is CPU stolen while burst runs out)"
  if command -v vmstat >/dev/null 2>&1; then
    paging="$(vmstat 1 5)"
    printf '%s\n' "$paging"
  else
    echo "(vmstat not installed)"
  fi

  banner "Top 15 processes by resident set"
  # sed reads the whole listing, so ps is never cut off mid-write, which under
  # pipefail would end the subcommand on a broken pipe.
  ps -eo rss,pid,user,comm --sort=-rss | sed -n '1,16p'

  banner "Per-container memory"
  checked crr_warn "memory-detail: docker stats" -- sudo docker stats --no-stream

  if (( check )); then judge_memory "$paging"; fi
}

# judge_memory <vmstat output>: memory-detail's --check.
judge_memory() {
  local total avail swapping
  banner "Quiet-host check"
  total="$(meminfo_kb MemTotal)"
  avail="$(meminfo_kb MemAvailable)"
  if [[ -z "$total" || -z "$avail" ]]; then
    crr_error "memory-detail: the memory total or the memory available could not be read, so the check proves nothing"
  elif (( avail * 5 < total )); then
    crr_error "memory-detail: ${avail} kB of ${total} kB is available, under a fifth"
  else
    echo "MEMORY OK: ${avail} kB of ${total} kB available, at least a fifth"
  fi
  # vmstat names its columns on the second line; its first sample is an average
  # since the host booted, so it is left out. Prints the samples that swapped,
  # or "unread" when the columns or the samples are not there.
  swapping="$(awk '
      { for (i = 1; i <= NF; i++) { if ($i == "si") si = i; if ($i == "so") so = i } }
      si && so && $si ~ /^[0-9]+$/ && $so ~ /^[0-9]+$/ { n++; if (n > 1 && ($si > 0 || $so > 0)) bad++ }
      END { if (n < 2) print "unread"; else print bad + 0 }' <<<"$1")"
  case "$swapping" in
    unread) crr_error "memory-detail: vmstat gave no paging samples, so the check proves nothing" ;;
    0) echo "PAGING OK: no page was swapped in or out" ;;
    *) crr_error "memory-detail: the host swapped in ${swapping} of its samples" ;;
  esac
}

# Samples available memory across a window and reports the minimum reached.
# The floor has to clear the deepest dip an encode actually causes, and a
# steady-state reading taken before or after one does not show that dip; only
# a sample running through the encode does.
cmd_memory_watch() {
  local seconds="${1:-300}"
  local interval=2
  # A duration that is not a whole number of seconds above zero ends the loop
  # before any sample, and the report would then print empty minimums as 0 MB.
  if [[ ! "$seconds" =~ ^[1-9][0-9]*$ ]]; then
    echo "usage: memory-watch [seconds], a whole number of seconds above zero" >&2
    exit 2
  fi
  if [[ -z "$(meminfo_kb MemAvailable)" ]]; then
    echo "ERROR: /proc/meminfo has no MemAvailable line; nothing to sample." >&2
    exit 2
  fi
  banner "Sampling host memory every ${interval}s for ${seconds}s"
  echo "Start the upload now. The minimum reached is the figure the admission floor must clear."
  echo ""
  printf '%-9s %16s %13s\n' 'elapsed' 'MemAvailable' 'SwapFree'
  local start=$SECONDS
  local elapsed avail_kb swapfree_kb
  local min_avail_kb='' min_swapfree_kb=''
  while (( SECONDS - start < seconds )); do
    elapsed=$(( SECONDS - start ))
    avail_kb=$(meminfo_kb MemAvailable)
    swapfree_kb=$(meminfo_kb SwapFree)
    [[ -n "$avail_kb" ]] || avail_kb=0
    [[ -n "$swapfree_kb" ]] || swapfree_kb=0
    printf '%-9s %13s MB %10s MB\n' "${elapsed}s" "$(( avail_kb / 1024 ))" "$(( swapfree_kb / 1024 ))"
    if [[ -z "$min_avail_kb" ]] || (( avail_kb < min_avail_kb )); then
      min_avail_kb=$avail_kb
    fi
    if [[ -z "$min_swapfree_kb" ]] || (( swapfree_kb < min_swapfree_kb )); then
      min_swapfree_kb=$swapfree_kb
    fi
    sleep "$interval"
  done
  # A figure it could not read is an error, never a reading: with no sample
  # taken there is no minimum to report.
  if [[ -z "$min_avail_kb" ]]; then
    crr_error "memory-watch: no sample was taken in ${seconds}s, so no minimum was reached"
    exit 1
  fi
  banner "Minimum reached over ${seconds}s"
  echo "MemAvailable: $(( min_avail_kb / 1024 )) MB"
  echo "SwapFree    : $(( min_swapfree_kb / 1024 )) MB"
  echo ""
  echo "A swap figure that fell during the window means the encode's working set"
  echo "went to disk, which costs encode time against the ffmpeg budget."
}

cmd_disk() {
  banner "df -h /"
  df -h /
  banner "DB file + WAL + SHM sizes on host"
  checked crr_error "disk: the database files at ${DB_HOST_PATH}" -- sudo ls -lh "$DB_HOST_PATH"*
  banner "Docker images, containers, volumes and build cache"
  checked crr_warn "disk: docker system df" -- sudo docker system df
  banner "systemd journal"
  checked crr_warn "disk: journalctl --disk-usage" -- sudo journalctl --disk-usage
  # Set aside by a restore and by a migrating deploy, each named for the UTC
  # moment it was taken, and pruned after seven days; reclaim-host-disk.sh
  # removes the older ones.
  banner "Set-aside database copies (name carries when each was taken)"
  local copies=()
  shopt -s nullglob
  copies=("${DB_HOST_PATH}".pre-restore.* "${DB_HOST_PATH}".pre-restore-wal.* "${DB_HOST_PATH}".pre-migration.*)
  shopt -u nullglob
  if (( ${#copies[@]} == 0 )); then
    echo "(none)"
  else
    checked crr_warn "disk: the set-aside database copies" -- sudo du -h -- "${copies[@]}"
  fi
}
# Where the host's Amazon Linux release came from. The release a host runs is
# meant to move only when the pin does, so a host found past its pin is
# answered from the host's own record: the release the image booted with, every
# dnf transaction since, the release each transaction that changed the release
# package resolved its repositories against, the command lines dnf logged, and
# any release variable file that would override the one a command passes.
# Read-only: dnf runs from its cache only and never refreshes metadata.
cmd_dnf_history() {
  banner "Release now"
  checked crr_warn "dnf-history: /etc/amazon-linux-release" -- cat /etc/amazon-linux-release
  checked crr_warn "dnf-history: rpm -q system-release" -- \
    rpm -q --qf '%{NAME}-%{VERSION}-%{RELEASE} installed %{INSTALLTIME:date}\n' system-release

  banner "dnf release variable files"
  local f found=0
  for f in /etc/dnf/vars/*; do
    [[ -e "$f" ]] || continue
    found=1
    printf '%s = %s\n' "$f" "$(head -c 200 "$f")"
  done
  [[ "$found" -eq 1 ]] || echo "(no file in /etc/dnf/vars)"

  banner "dnf history list"
  checked crr_warn "dnf-history: dnf history list" -- sudo dnf -C -q history list

  # A package name selects every transaction that manipulated it, so no
  # transaction number is read out of dnf's table.
  banner "Transactions that changed system-release"
  checked crr_warn "dnf-history: dnf history info system-release" -- sudo dnf -C -q history info system-release

  banner "Commands and release lines dnf logged"
  # grep exits 1 on no match, which is an answer; 2 is a log it could not read,
  # which is reported with grep's own message.
  local lines rc
  rc=0
  lines="$(sudo grep -hE 'Command: |releasever' /var/log/dnf.log* 2>&1)" || rc=$?
  if (( rc == 0 )); then
    printf '%s\n' "$lines" | sort | tail -n 80
  elif (( rc == 1 )); then
    echo "(no matching line in /var/log/dnf.log*)"
  else
    crr_warn "dnf-history: /var/log/dnf.log* could not be read (grep exit ${rc}): ${lines##*$'\n'}"
  fi

  banner "Package lines the instance's first boot logged"
  rc=0
  lines="$(sudo grep -hiE 'dnf|yum|releasever|system-release' /var/log/cloud-init-output.log /var/log/cloud-init.log 2>&1)" || rc=$?
  if (( rc == 0 )); then
    printf '%s\n' "$lines" | tail -n 40
  elif (( rc == 1 )); then
    echo "(no matching line in the cloud-init logs)"
  else
    crr_warn "dnf-history: the cloud-init logs could not be read (grep exit ${rc}): ${lines##*$'\n'}"
  fi
}

# show_status <unit...>: systemctl status for the units. It exits 3 for a unit
# that is not running, which for a oneshot service between its runs is the
# normal state, so that exit is not the verdict: whether each unit that must run
# is running is asked with is-active below. Any other failure is reported.
show_status() {
  local rc=0
  sudo systemctl status "$@" --no-pager -l || rc=$?
  (( rc == 0 || rc == 3 )) || crr_warn "systemd: systemctl status $*: exit ${rc}"
}

# must_be_active <unit>: a unit the site needs running, reported when it is not.
must_be_active() {
  local state rc=0
  state="$(sudo systemctl is-active "$1" 2>&1)" || rc=$?
  (( rc == 0 )) || crr_error "systemd: $1 is not active (systemctl is-active: ${state##*$'\n'})"
}

cmd_systemd() {
  banner "systemctl status footbag.service"
  show_status footbag.service
  must_be_active footbag.service
  # The service's own journal holds why a start was refused or the stack
  # stopped (a pre-start guard's message, a compose failure), which the status
  # summary truncates.
  banner "footbag.service journal, last 40 lines"
  checked crr_warn "systemd: footbag.service journal" -- \
    sudo journalctl -u footbag.service --no-pager -n 40 --output=short-iso
  # Two files beside the database change what the services do: a pending
  # erasure replay keeps the site from starting and the backup refusing, and a
  # declared restore lets the next backup accept a database that does not
  # continue the stored history. Neither shows anywhere else.
  local db_dir marker
  db_dir="$(dirname "$DB_HOST_PATH")"
  banner "markers in ${db_dir}"
  for marker in .erasure-replay-pending .declared-restore; do
    if sudo test -e "${db_dir}/${marker}"; then
      echo "${marker}: present"
    else
      echo "${marker}: absent"
    fi
  done
  # The backup service's own journal is the only place a refused or failed
  # backup says why (a database that does not continue the stored history, a
  # pending erasure replay, an unreadable lineage record), so it is read here
  # beside the service rather than left to a hand-typed journalctl.
  banner "systemctl status footbag-backup.timer footbag-backup.service"
  show_status footbag-backup.timer footbag-backup.service
  must_be_active footbag-backup.timer
  banner "footbag-backup.service journal, last 40 lines"
  checked crr_warn "systemd: footbag-backup.service journal" -- \
    sudo journalctl -u footbag-backup.service --no-pager -n 40 --output=short-iso
  # The burst monitor publishes the CPU burst capacity the burst alarm watches.
  # When no reading arrives, only its own journal says why (a read the host's
  # role is not granted, a missing instance-name parameter, no datapoint in
  # Lightsail's window), so it is read here too.
  banner "systemctl status footbag-burst-monitor.timer footbag-burst-monitor.service"
  show_status footbag-burst-monitor.timer footbag-burst-monitor.service
  must_be_active footbag-burst-monitor.timer
  banner "footbag-burst-monitor.service journal, last 40 lines"
  checked crr_warn "systemd: footbag-burst-monitor.service journal" -- \
    sudo journalctl -u footbag-burst-monitor.service --no-pager -n 40 --output=short-iso
}

# ---------------- Host access ----------------

# Who can reach this host and how, read from the host's own effective state
# rather than from a config file. Read-only.
#
# Four sections, because each has produced a failure that read as one of the
# others. sshd's effective settings come first and matter most: creating a
# dev-and-tester's named account while password authentication is on produces a
# password-loginable login whose password also unlocks sudo, and nothing in the
# provisioning path notices. The settings are taken from `sshd -T` because an
# Include directive means the file on disk is not the configuration in force.
#
# The provider's default account and the provider agent are here together
# because the browser-based console depends on both: it signs in as that
# account, and the agent is what admits it. A console that fails immediately,
# with the provider's own error rather than a timeout, is a question about this
# host rather than about the operator's network, and these two sections are the
# answer.
#
# The last section is the only enumeration of host logins that exists: who holds
# host access is read here, live, and no stored record duplicates it.
# Fingerprints only: a fingerprint
# identifies a key without carrying it, which is what a record needs and all it
# may hold.
cmd_host_access() {
  banner "sshd effective settings"
  local out
  if out="$(sudo sshd -T 2>&1)"; then
    # grep exits 1 when no setting matches, which is an answer.
    grep -iE '^(port|passwordauthentication|permitrootlogin|pubkeyauthentication|allowusers|allowgroups|denyusers|denygroups) ' <<<"$out" \
      | sort || [[ $? == 1 ]]
  else
    crr_error "host-access: sshd -T failed, so the effective sshd settings are unknown: ${out##*$'\n'}"
  fi

  banner "Provider default account"
  local acct found=0 keyfile
  for acct in ec2-user ubuntu admin bitnami; do
    getent passwd "$acct" >/dev/null 2>&1 || continue
    found=1
    printf '%s\n' "$acct"
    printf '  shell:    %s\n' "$(getent passwd "$acct" | cut -d: -f7)"
    if out="$(sudo passwd -S "$acct" 2>&1)"; then
      printf '  password: %s (P set, L locked, NP none)\n' "$(cut -d' ' -f2 <<<"$out")"
    else
      printf '  password: (unread)\n'
      crr_warn "host-access: passwd -S ${acct} failed: ${out##*$'\n'}"
    fi
    printf '  groups:   %s\n' "$(account_groups "$acct")"
    keyfile="$(getent passwd "$acct" | cut -d: -f6)/.ssh/authorized_keys"
    if sudo test -s "$keyfile"; then
      key_fingerprints '  key:      ' "$keyfile"
    else
      echo "  key:      absent or empty"
    fi
  done
  [[ "$found" -eq 1 ]] || echo "(no provider default account present)"

  banner "Provider agent units"
  if out="$(systemctl list-units --type=service --all --no-pager --no-legend 2>&1)"; then
    grep -i lightsail <<<"$out" || echo "(no service unit name matches lightsail)"
  else
    crr_warn "host-access: systemctl list-units failed, so the provider agent units are unknown: ${out##*$'\n'}"
  fi

  banner "Accounts that can log in"
  local user home shell
  while IFS=: read -r user _ _ _ _ home shell; do
    case "$shell" in */nologin|*/false|'') continue ;; esac
    printf '%s  shell=%s  groups=%s\n' "$user" "$shell" "$(account_groups "$user")"
    if sudo test -s "${home}/.ssh/authorized_keys"; then
      key_fingerprints '    ' "${home}/.ssh/authorized_keys"
    fi
  done < <(getent passwd | sort -t: -k3 -n)
}

# account_groups <user>: the user's groups, or "(unread)" with a warning.
account_groups() {
  local out
  if out="$(id -nG "$1" 2>&1)"; then
    printf '%s' "$out"
  else
    printf '(unread)'
    crr_warn "host-access: id -nG $1 failed: ${out##*$'\n'}"
  fi
}

# key_fingerprints <prefix> <authorized_keys>: one fingerprint per key, or a
# warning carrying ssh-keygen's reason when the file cannot be parsed.
key_fingerprints() {
  local prefix="$1" file="$2" out
  if out="$(sudo ssh-keygen -l -f "$file" 2>&1)"; then
    sed "s/^/${prefix}/" <<<"$out"
  else
    echo "${prefix}(present, unparsable)"
    crr_warn "host-access: ${file} could not be read as keys: ${out##*$'\n'}"
  fi
}

# ---------------- AWS ----------------

cmd_aws_whoami() {
  banner "aws sts get-caller-identity (from inside web container)"
  checked crr_error "aws-whoami: aws sts get-caller-identity in the web container" -- \
    compose exec -T web sh -c 'aws sts get-caller-identity 2>&1'
}

cmd_ses_identity() {
  banner "SES identity verification for SES_FROM_IDENTITY"
  local ident
  ident=$(sudo awk -F= '$1=="SES_FROM_IDENTITY"{sub(/^[^=]*=/,""); print}' "$ENV_FILE" | tail -1)
  if [[ -z "$ident" ]]; then
    crr_error "ses-identity: SES_FROM_IDENTITY is not set in ${ENV_FILE}, so the site has no sending identity"
    return
  fi
  echo "Identity: $ident"
  # argv-leak hardening: pipe the identity into the container via stdin and
  # rebind inside the in-container shell. Avoids inlining $ident into the
  # `sh -c` argument (which lands the value in argv of the docker compose
  # subprocess on the host).
  printf '%s' "$ident" \
    | checked crr_error "ses-identity: get-identity-verification-attributes" -- \
        compose exec -T web sh -c 'ident=$(cat); aws ses get-identity-verification-attributes --identities "$ident" 2>&1'
}

cmd_ses_quota() {
  banner "SES send quota"
  checked crr_error "ses-quota: aws ses get-send-quota" -- compose exec -T web sh -c 'aws ses get-send-quota 2>&1'
}

cmd_ses_suppression() {
  local email="${1:?usage: ses-suppression <email>}"
  banner "SES suppression for $(mask_email "$email")"
  # argv-leak hardening: pipe the email into the container via stdin and
  # rebind inside the in-container shell. Same pattern as cmd_ses_identity.
  # The provider's answer names the address too, so it is masked on the way out.
  # An address that is not suppressed is answered with NotFoundException, which
  # is the answer and not a failure; any other failed lookup is reported. The
  # report names no address: the lookup's own output, masked, is above it.
  local out rc=0
  out="$(printf '%s' "$email" \
    | compose exec -T web sh -c 'email=$(cat); aws sesv2 get-suppressed-destination --email-address "$email" 2>&1')" || rc=$?
  sed -E 's/([[:alnum:]])[[:alnum:]._%+-]*@/\1***@/g' <<<"$out"
  if (( rc != 0 )) && ! grep -q 'NotFoundException' <<<"$out"; then
    crr_error "ses-suppression: the lookup failed (exit ${rc}); its masked output above says why"
  fi
}

# With --since <UTC time>, it is also the proof that the bounce feed works end to
# end: it exits 3 unless a bounce notification was processed after that time.
# The feed's own claim row is the proof, not an audit entry, because a bounce
# for an address no member holds (the provider's bounce simulator) is recorded
# there and nowhere else: the audit log keeps nothing about such an address.
cmd_ses_bounces() {
  if [[ "${1:-}" == --since ]]; then
    local since="${2:-}"
    [[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
      || { echo "usage: ses-bounces [--since <YYYY-MM-DDTHH:MM:SSZ>]" >&2; exit 2; }
    banner "SES bounce notifications processed after ${since}"
    # The time passed the strict pattern above, so it is safe inside the
    # JavaScript string it is written into.
    { printf "const SINCE = '%s';\n" "$since"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const since = Date.parse(SINCE);
const rows = db.prepare(`SELECT message_id, processed_at, mail_message_id FROM ses_events WHERE event_type = 'bounce' ORDER BY processed_at DESC LIMIT 50`).all()
  .filter(r => Date.parse(r.processed_at) > since);
// The mail id is the provider's id for the bounced message, the MessageId the
// sender printed, so the operator can tie this row to the probe they sent.
for (const r of rows) console.log(`BOUNCE ${r.processed_at} ${r.message_id} mail=${r.mail_message_id ?? 'none'}`);
if (rows.length === 0) {
  console.log(`NO BOUNCE processed after ${SINCE}: the bounce feed has not delivered it yet, or is broken.`);
  process.exit(3);
}
console.log(`BOUNCE FEED OK: ${rows.length} processed after ${SINCE}`);
JS
    } | node_run
    return
  fi
  banner "SES bounce/complaint events (ses_events rows written by the feedback webhook)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log('by type :', db.prepare(`SELECT event_type, COUNT(*) c FROM ses_events GROUP BY event_type`).all());
console.log(db.prepare(`SELECT message_id, event_type, created_at, processed_at FROM ses_events ORDER BY processed_at DESC LIMIT 50`).all());
JS
}

# The alarms the admin alarms page lists as active, unacknowledged. Exits 3 while
# any is, so a check that the estate is quiet after a test alarm can be a read.
cmd_active_alarms() {
  banner "Active alarms (system_alarm_events with status active)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const rows = db.prepare(`SELECT alarm_type, severity, raised_at FROM system_alarm_events WHERE status = 'active' ORDER BY raised_at, alarm_type`).all();
for (const r of rows) console.log(`ACTIVE ${r.severity} ${r.alarm_type} raised ${r.raised_at}`);
if (rows.length > 0) {
  console.log(`${rows.length} alarm(s) active: open /admin/alarms to see and acknowledge them.`);
  process.exit(3);
}
console.log('NO ACTIVE ALARMS');
JS
}

# The site's own record that an alarm raised and then cleared since a time: the
# rows the alarm topic's feed wrote, which is what /admin/alarms shows. A drill
# that raises an alarm on purpose proves with this that the feed carried both
# the raise and the return to normal. Exits 3 unless at least one row was both
# raised and cleared since then.
cmd_alarm_events() {
  local since="" alarm=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --since) since="${2:-}"; shift 2 || shift ;;
      --alarm) alarm="${2:-}"; shift 2 || shift ;;
      *) echo "usage: alarm-events --since <YYYY-MM-DDTHH:MM:SSZ> [--alarm <name>]" >&2; exit 2 ;;
    esac
  done
  [[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
    || { echo "usage: alarm-events --since <YYYY-MM-DDTHH:MM:SSZ> [--alarm <name>]" >&2; exit 2; }
  [[ -z "$alarm" || "$alarm" =~ ^[A-Za-z0-9_.-]+$ ]] \
    || { echo "usage: alarm-events --since <YYYY-MM-DDTHH:MM:SSZ> [--alarm <name>]" >&2; exit 2; }
  banner "Alarms raised and cleared since ${since}${alarm:+ (${alarm})}"
  # Both values passed the strict patterns above, so they are safe inside the
  # JavaScript strings they are written into.
  { printf "const SINCE = '%s';\nconst ALARM = '%s';\n" "$since" "$alarm"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const since = Date.parse(SINCE);
const rows = db.prepare(`SELECT alarm_type, raised_at, cleared_at FROM system_alarm_events
    WHERE cleared_at IS NOT NULL AND (? = '' OR alarm_type = ?) ORDER BY raised_at, alarm_type`).all(ALARM, ALARM)
  .filter(r => Date.parse(r.raised_at) >= since);
for (const r of rows) console.log(`RAISED ${r.alarm_type} ${r.raised_at}  CLEARED ${r.cleared_at}`);
if (rows.length === 0) {
  console.log(`NO ALARM raised and cleared since ${SINCE}`);
  process.exit(3);
}
JS
  } | node_run
}

cmd_kms_probe() {
  banner "KMS Sign probe (minimal payload against JWT_KMS_KEY_ID)"
  # A failed Sign exits non-zero, so a signer that cannot sign fails the run
  # rather than printing its reason and exiting as if it had.
  checked crr_error "kms-probe: KMS Sign against JWT_KMS_KEY_ID" -- \
    compose exec -T web sh -c 'node -e "const {KMSClient,SignCommand}=require(\"@aws-sdk/client-kms\"); const c=new KMSClient({region:process.env.AWS_REGION}); c.send(new SignCommand({KeyId:process.env.JWT_KMS_KEY_ID,Message:Buffer.from(\"probe\"),SigningAlgorithm:\"RSASSA_PKCS1_V1_5_SHA_256\"})).then(r=>console.log(\"ok kid=\"+r.KeyId)).catch(e=>{console.error(\"KMS probe failed:\",e.name,e.message);process.exitCode=1})"'
}

cmd_jwt_kid() {
  banner "JWT_KMS_KEY_ID the signer is configured to use"
  # ENV_FILE is root:root 0600, so a non-root grep returns nothing and the
  # subsequent `sudo cat` reads an empty pipe. Use sudo for the grep itself
  # so the diagnostic actually returns the value. The KMS key id is not a
  # secret (it is logged by `aws kms describe-key` against any principal
  # with kms:DescribeKey), so reading it via sudo is operationally safe.
  # grep exits 1 when the file has no such line and 2 when it cannot read it;
  # the signer needs the line, so both are reported.
  local out rc=0
  out="$(sudo grep '^JWT_KMS_KEY_ID=' "$ENV_FILE" 2>&1)" || rc=$?
  if (( rc == 0 )); then
    printf '%s\n' "$out"
  elif (( rc == 1 )); then
    crr_error "jwt-kid: ${ENV_FILE} has no JWT_KMS_KEY_ID line, so the signer has no key"
  else
    crr_error "jwt-kid: ${ENV_FILE} could not be read: ${out##*$'\n'}"
  fi
}

# ---------------- Data integrity ----------------

cmd_orphans() {
  banner "Orphan checks (dangling FKs)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const check = (label, sql) => console.log(label + ':', db.prepare(sql).get().c);
check('outbox_emails with missing member',
  `SELECT COUNT(*) c FROM outbox_emails o WHERE o.recipient_member_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id = o.recipient_member_id)`);
check('members with missing historical_person_id',
  `SELECT COUNT(*) c FROM members m WHERE m.historical_person_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM historical_persons hp WHERE hp.person_id = m.historical_person_id)`);
check('audit_entries with actor_member_id pointing nowhere',
  `SELECT COUNT(*) c FROM audit_entries a WHERE a.actor_member_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id = a.actor_member_id)`);
JS
}

cmd_stubs() {
  banner "Stub historical_persons (person_id prefix 'stub_')"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(db.prepare(`SELECT person_id, person_name, created_at FROM historical_persons WHERE person_id LIKE 'stub_%' ORDER BY created_at DESC LIMIT 50`).all());
JS
}

cmd_unverified_members() {
  local days="${1:-1}"
  # A mistyped age would otherwise reach SQLite as no cutoff at all and print
  # an empty listing that reads as "nobody is stuck".
  if ! [[ "$days" =~ ^[0-9]{1,5}$ ]] || (( 10#$days < 1 )); then
    crr_error "unverified-members: the age must be a whole number of days from 1 to 99999 (got '${days}')"
    return 2
  fi
  days="$((10#$days))"
  banner "Members unverified older than ${days} day(s)"
  # The cutoff is written in the stored ISO form, with its T: the space
  # datetime() writes sorts before the T, so a member created on the cutoff's
  # calendar day would read as newer than it.
  node_masked DAYS="$days" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const days = parseInt(process.env.DAYS || '1', 10);
const rows = db.prepare(`SELECT id, slug, login_email, created_at FROM members WHERE email_verified_at IS NULL AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) ORDER BY created_at DESC LIMIT 50`).all('-' + days + ' days');
console.log(maskRows(rows));
JS
}

cmd_merge_drift() {
  banner "Members with HP-field drift vs historical_persons"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const rows = db.prepare(`SELECT m.slug, m.country AS m_country, hp.country AS hp_country, m.is_hof AS m_hof, hp.hof_member AS hp_hof, m.hof_inducted_year AS m_year, hp.hof_induction_year AS hp_year FROM members m JOIN historical_persons hp ON hp.person_id = m.historical_person_id WHERE m.deleted_at IS NULL AND m.personal_data_purged_at IS NULL AND ((m.country IS NULL AND hp.country IS NOT NULL) OR (COALESCE(m.is_hof,0) <> COALESCE(hp.hof_member,0)) OR (m.hof_inducted_year IS NULL AND hp.hof_induction_year IS NOT NULL)) LIMIT 50`).all();
console.log(rows);
JS
}

cmd_slug_collisions() {
  banner "Case-insensitive slug collisions"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(db.prepare(`SELECT lower(slug) lslug, COUNT(*) c FROM members GROUP BY lower(slug) HAVING c > 1`).all());
JS
}

cmd_email_dupes() {
  banner "login_email_normalized duplicates"
  node_masked <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log(maskRows(db.prepare(`SELECT login_email_normalized, COUNT(*) c FROM members GROUP BY login_email_normalized HAVING c > 1`).all()));
JS
}

# ---------------- Audit ----------------

cmd_worker_status() {
  # Worker container health: restart count, last restart timestamp, current
  # process inside the container. Distinct from worker-logs (which tails
  # stdout); this is "is the process actually running and how often does it
  # crash."
  banner "worker container status"
  compose ps worker
  echo ""
  banner "worker container restart history (last 5)"
  # docker inspect surfaces RestartCount and the timestamps of the last
  # state transitions. Useful to detect crash-loops.
  local cid
  cid=$(compose ps -q worker)
  if [[ -z "$cid" ]]; then
    crr_error "worker-status: the worker container is not running"
    return
  fi
  sudo docker inspect --format \
    'RestartCount: {{.RestartCount}}
StartedAt:    {{.State.StartedAt}}
FinishedAt:   {{.State.FinishedAt}}
Status:       {{.State.Status}}
ExitCode:     {{.State.ExitCode}}
Error:        {{.State.Error}}' \
    "$cid"
  echo ""
  banner "process tree inside worker"
  checked crr_warn "worker-status: ps -ef inside the worker" -- compose exec -T worker ps -ef
}

cmd_image_status() {
  # Image worker container health (the standalone Sharp pipeline served via
  # HTTP). Same shape as worker-status. Confirms the image:4000 service is
  # alive on the docker network so web's avatar processing doesn't 502.
  banner "image container status"
  compose ps image
  echo ""
  local cid
  cid=$(compose ps -q image)
  if [[ -z "$cid" ]]; then
    crr_error "image-status: the image container is not running"
    return
  fi
  sudo docker inspect --format \
    'RestartCount: {{.RestartCount}}
StartedAt:    {{.State.StartedAt}}
Status:       {{.State.Status}}
Health:       {{.State.Health.Status}}' \
    "$cid"
  echo ""
  banner "image worker /health probe (from inside web container)"
  checked crr_error "image-status: GET http://image:4000/health from the web container" -- \
    compose exec -T web wget -qO- http://image:4000/health
}

cmd_legacy_claims() {
  # Recent claim merges (audit-trail). Shows both legacy-account claims and
  # HP claims, ordered by most recent. Useful for verifying claim flow is
  # exercised in staging and for investigating disputed merges.
  local n="${1:-20}"
  banner "audit_entries — recent claim merges (last $n)"
  node_with N="$n" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const n = parseInt(process.env.N || '20', 10);
const rows = db.prepare(`
  SELECT occurred_at, action_type, actor_member_id, entity_id,
         substr(metadata_json, 1, 200) metadata
  FROM audit_entries
  WHERE action_type IN ('claim.legacy_account', 'claim.historical_person')
  ORDER BY occurred_at DESC LIMIT ?
`).all(n);
console.log(rows);
JS
}

cmd_tier_mapping() {
  # The cutover's tier-mapping dry run: the tier each unclaimed old account would
  # be granted if it were claimed today, by the same precedence the claim applies
  # (honours from the account or its linked historical record, or ever-paid Tier 2,
  # give Tier 2; bought Tier 1 Lifetime or active Tier 1 Annual give Tier 1; anything
  # else Tier 0). Board standing and Tier 3 are granted separately and not
  # previewed. Opened read-only, so no grant is written. Counts only: what leaves
  # the host names no account. Exits 3 when no account from the footbag.org export
  # is loaded, since a preview of an unloaded database answers nothing.
  [[ $# -eq 0 ]] || { echo "usage: tier-mapping" >&2; exit 2; }
  banner "legacy_members: tier-mapping dry run (read-only; no grant written)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const loaded = db.prepare("SELECT COUNT(*) FROM legacy_members WHERE import_source = 'legacy_site_data'").pluck().get();
const rows = db.prepare(`
  SELECT lm.is_hof, lm.is_bap, hp.hof_member AS hp_hof, hp.bap_member AS hp_bap,
         lm.legacy_ever_paid_tier2, lm.legacy_ever_paid_tier1_lifetime,
         lm.legacy_tier1_annual_active_at_cutover
  FROM legacy_members lm
  LEFT JOIN historical_persons hp ON hp.legacy_member_id = lm.legacy_member_id
  WHERE lm.claimed_by_member_id IS NULL
`).all();
const claimed = db.prepare('SELECT COUNT(*) FROM legacy_members WHERE claimed_by_member_id IS NOT NULL').pluck().get();
const mapRow = (r) => {
  if (r.is_hof || r.is_bap || r.hp_hof || r.hp_bap) return ['tier2', 'p_honors'];
  if (r.legacy_ever_paid_tier2) return ['tier2', 'p_ever_paid_tier2'];
  if (r.legacy_ever_paid_tier1_lifetime) return ['tier1', 'p_tier1_lifetime'];
  if (r.legacy_tier1_annual_active_at_cutover) return ['tier1', 'p_tier1_annual_active'];
  return ['tier0', 'p_default'];
};
const byTier = { tier2: 0, tier1: 0, tier0: 0 };
const byRule = {};
for (const r of rows) {
  const [tier, rule] = mapRow(r);
  byTier[tier]++;
  byRule[rule] = (byRule[rule] ?? 0) + 1;
}
console.log(`TIER-MAPPING loaded from the export: ${loaded}`);
console.log(`TIER-MAPPING unclaimed rows examined: ${rows.length}`);
console.log(`TIER-MAPPING already claimed, skipped: ${claimed}`);
for (const tier of ['tier2', 'tier1', 'tier0']) console.log(`TIER-MAPPING ${tier}: ${byTier[tier]}`);
for (const rule of Object.keys(byRule).sort()) console.log(`TIER-MAPPING rule ${rule}: ${byRule[rule]}`);
if (loaded === 0) {
  console.log('TIER-MAPPING NOT LOADED: no account from the footbag.org export is in this database, so there is nothing to preview.');
  process.exit(3);
}
JS
}

cmd_import_counts() {
  # The host's half of the post-import reconciliation: what the member load left,
  # as counts and SHA-256 digests only, so no id or value leaves the host.
  # scripts/verify-final-import.sh compares these with what the build's own files
  # say the load must have left. Ids are ordered by SQLite's binary collation and
  # each digest line is "<id>" or "<id><TAB><value>", a NULL read as empty, the
  # same lines the build side hashes. The spot columns are the ones the loader
  # copies through unchanged, so a difference is a load that went wrong rather
  # than a value the loader rewrote. Also the migration ledger's baseline row,
  # which every build writes exactly once.
  [[ $# -eq 0 ]] || { echo "usage: import-counts" >&2; exit 2; }
  banner "legacy_members: what the member load left (counts and digests only)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const { createHash } = require('crypto');
const digest = (lines) => {
  const h = createHash('sha256');
  for (const line of lines) h.update(`${line}\n`);
  return h.digest('hex');
};
const LOADED = "import_source = 'legacy_site_data'";
const count = (where) => db.prepare(`SELECT COUNT(*) FROM legacy_members WHERE ${where}`).pluck().get();
console.log(`IMPORT loaded=${count(LOADED)}`);
console.log(`IMPORT other=${count(`NOT (${LOADED}) OR import_source IS NULL`)}`);
console.log(`IMPORT claimed=${count('claimed_by_member_id IS NOT NULL')}`);
const ids = db.prepare(`SELECT legacy_member_id FROM legacy_members WHERE ${LOADED} ORDER BY legacy_member_id`).pluck().all();
console.log(`IMPORT ids_sha256=${digest(ids)}`);
for (const col of ['legacy_user_id', 'country', 'is_bap', 'legacy_ever_paid_tier2',
                   'legacy_ever_paid_tier1_lifetime', 'legacy_tier1_annual_active_at_cutover']) {
  const rows = db.prepare(`SELECT legacy_member_id AS id, ${col} AS v FROM legacy_members WHERE ${LOADED} ORDER BY legacy_member_id`).all();
  console.log(`IMPORT col ${col}=${digest(rows.map((r) => `${r.id}\t${r.v ?? ''}`))}`);
}
const baseline = db.prepare("SELECT checksum FROM schema_migrations WHERE filename = 'baseline:schema.sql'").pluck().all();
console.log(`LEDGER baseline_rows=${baseline.length}`);
console.log(`LEDGER baseline_checksum=${baseline.length === 1 ? baseline[0] : 'none'}`);
JS
}

cmd_claim_conversion() {
  # The claim-wizard conversion reading for the 48-hour watch: of the members
  # registered since the time, how many reached the wizard's claim step, and how
  # they answered it. The candidates a member was shown are not counted, because
  # a page view records nothing. A prospective member's claim and its evidence are
  # held on the claim step's task row until onboarding completes, and written to
  # the audit log then, so both places are read. A reading, not a check: counts
  # only, exit 0.
  [[ "${1:-}" == --since && "${2:-}" =~ $ISO_UTC_RE && $# -eq 2 ]] \
    || { echo "usage: claim-conversion --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
  banner "members: claim-wizard conversion since $2"
  # The time passed the strict pattern, so it is safe inside the script text.
  { printf "const SINCE_ISO = '%s';\n" "$(with_ms "$2")"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const members = db.prepare(`SELECT id, email_verified_at FROM members_active
    WHERE is_system = 0 AND password_hash IS NOT NULL AND id NOT LIKE 'member_persona_%'
      AND created_at >= ?`).all(SINCE_ISO);
const task = db.prepare('SELECT state, answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?');
const audited = db.prepare(`SELECT COUNT(*) FROM audit_entries WHERE entity_type = 'member' AND entity_id = ?
    AND action_type IN (SELECT value FROM json_each(?))`).pluck();
const onboarded = db.prepare('SELECT 1 FROM members_onboarded WHERE id = ?');
const has = (id, actions) => audited.get(id, JSON.stringify(actions)) > 0;
const droppedClaim = db.prepare(`SELECT COUNT(*) FROM audit_entries WHERE action_type = 'wizard.held_answer.dropped'
    AND entity_type = 'member' AND entity_id = ? AND json_extract(metadata_json, '$.answer_kind') = 'claim'`).pluck();
const n = { verified: 0, reached: 0, answered: 0, held: 0, applied: 0, dropped: 0, withoutLinking: 0, refused: 0, complete: 0 };
for (const m of members) {
  if (m.email_verified_at) n.verified++;
  if (onboarded.get(m.id)) n.complete++;
  const step = task.get(m.id, 'legacy_claim');
  let held = {};
  try { held = step?.answer_json ? JSON.parse(step.answer_json) : {}; } catch { held = {}; }
  const heldRefused = (held.audit ?? []).some((a) => a.actionType === 'claim.refused');
  if (heldRefused || has(m.id, ['claim.refused'])) n.refused++;
  if (task.get(m.id, 'personal_details')?.state !== 'completed') continue;
  n.reached++;
  if (step?.state !== 'completed') continue;
  n.answered++;
  if (held.claim) n.held++;
  else if (has(m.id, ['claim.legacy_account', 'claim.historical_person'])) n.applied++;
  else if (droppedClaim.get(m.id) > 0) n.dropped++;
  else n.withoutLinking++;
}
console.log(`CLAIM-CONVERSION registered since ${SINCE_ISO}: ${members.length}`);
console.log(`CLAIM-CONVERSION verified: ${n.verified}`);
console.log(`CLAIM-CONVERSION reached the claim step: ${n.reached}`);
console.log(`CLAIM-CONVERSION answered the claim step: ${n.answered}`);
console.log(`CLAIM-CONVERSION   with a claim: ${n.held + n.applied + n.dropped} (held until onboarding completes ${n.held}, applied ${n.applied}, dropped at completion ${n.dropped})`);
console.log(`CLAIM-CONVERSION   without linking: ${n.withoutLinking}`);
console.log(`CLAIM-CONVERSION members with a refused claim attempt: ${n.refused}`);
console.log(`CLAIM-CONVERSION onboarding complete: ${n.complete}`);
JS
  } | node_run
}

cmd_account_tokens() {
  # Recent account_tokens for a member (or all if no arg). Surfaces token
  # state (used vs unused vs expired) for the password reset and email verify
  # flows. Useful for "the user says their link doesn't work" investigations.
  local member="${1:-}"
  banner "account_tokens${member:+ for $member}"
  node_with MEMBER="$member" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const member = process.env.MEMBER || '';
const sql = member
  ? `SELECT id, member_id, token_type,
            issued_at, expires_at, used_at,
            CASE
              WHEN used_at IS NOT NULL THEN 'used'
              WHEN expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'expired'
              ELSE 'active'
            END AS state
     FROM account_tokens WHERE member_id = ? ORDER BY issued_at DESC LIMIT 20`
  : `SELECT id, member_id, token_type, issued_at, expires_at, used_at,
            CASE
              WHEN used_at IS NOT NULL THEN 'used'
              WHEN expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now') THEN 'expired'
              ELSE 'active'
            END AS state
     FROM account_tokens ORDER BY issued_at DESC LIMIT 20`;
const rows = member ? db.prepare(sql).all(member) : db.prepare(sql).all();
console.log(rows);
JS
}

cmd_work_queue() {
  # work_queue_items inspection across every work-queue-driven flow. Filter by
  # task type ('member_link_help_request', etc.) to focus on a specific producer.
  # The reason text is cut short because it can quote a member's own words.
  local task_type="${1:-}"
  banner "work_queue_items${task_type:+ type=$task_type}"
  node_with TASK_TYPE="$task_type" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const t = process.env.TASK_TYPE || '';
const cols = `id, task_type, entity_type, entity_id, status,
              opened_at, claimed_at, parked_at, resolved_at,
              substr(reason_text, 1, 80) reason_text`;
const sql = t
  ? `SELECT ${cols} FROM work_queue_items WHERE task_type = ?
     ORDER BY opened_at DESC, id DESC LIMIT 20`
  : `SELECT ${cols} FROM work_queue_items
     ORDER BY opened_at DESC, id DESC LIMIT 20`;
const rows = t ? db.prepare(sql).all(t) : db.prepare(sql).all();
console.log(rows);
JS
}

cmd_tier_status() {
  # Effective member tier: what the predicates (hasTier1Benefits / isTier2Plus
  # / isTier3) actually return for a given member, including admin
  # short-circuit. Resolves the gap between "what's in member_tier_grants"
  # (raw data) and "what does the gate decide" (effective behavior).
  local member="${1:?usage: tier-status <member-id-or-slug>}"
  banner "tier predicates for $member"
  node_with MEMBER="$member" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const m = process.env.MEMBER;
const memberRow = db.prepare(`
  SELECT id, slug, is_admin FROM members
  WHERE (id = ? OR slug = ?) AND personal_data_purged_at IS NULL
  LIMIT 1
`).get(m, m);
if (!memberRow) {
  console.error(`No member found for '${m}'.`);
  process.exit(2);
}
console.log('member          :', memberRow);
const tier = db.prepare(`
  SELECT * FROM member_tier_current WHERE member_id = ?
`).get(memberRow.id);
console.log('tier_current    :', tier);
const ap = db.prepare(`
  SELECT * FROM member_active_player_current WHERE member_id = ?
`).get(memberRow.id);
console.log('ap_current      :', ap);
console.log('admin short-circuit:', memberRow.is_admin === 1
  ? 'YES — predicates return true regardless of tier_current/ap_current'
  : 'no — predicates evaluate tier_current and ap_current');
JS
}

cmd_ap_reminders() {
  # active_player_reminder_sent inspection: which members have received
  # which reminders (idempotency-marker-table for the AP expiry worker).
  local member="${1:-}"
  banner "active_player_reminder_sent${member:+ for $member}"
  node_with MEMBER="$member" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const m = process.env.MEMBER || '';
const sql = m
  ? `SELECT id, member_id, expires_at, offset_label, sent_at
     FROM active_player_reminder_sent WHERE member_id = ?
     ORDER BY sent_at DESC LIMIT 20`
  : `SELECT id, member_id, expires_at, offset_label, sent_at
     FROM active_player_reminder_sent ORDER BY sent_at DESC LIMIT 20`;
const rows = m ? db.prepare(sql).all(m) : db.prepare(sql).all();
console.log(rows);
JS
}

cmd_stale_runs() {
  # Stale 'running' rows in system_job_runs: left behind by SIGKILL / OOM
  # of a worker pass. The next run of the same job reaps its own (>1h old)
  # automatically; this command surfaces them so operators can investigate
  # the cause (worker crash? host reboot? OOM?) before the auto-reap fires.
  banner "system_job_runs status='running' older than 1h (likely stale)"
  # A stale row is something to look into, not a failed read, so it is a
  # warning; the node program exits 1 to say it found one.
  checked crr_warn "stale-runs" -- compose exec -T web node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const rows = db.prepare(`
  SELECT id, job_name, started_at, version
  FROM system_job_runs
  WHERE status = 'running' AND started_at < ?
  ORDER BY started_at DESC
`).all(cutoff);
if (rows.length === 0) {
  console.log('OK: no stale running rows.');
} else {
  console.log(`FOUND ${rows.length} stale running row(s):`);
  console.log(rows);
  console.error(`${rows.length} job run(s) still marked running after an hour; a job that died mid-run leaves its row so`);
  process.exitCode = 1;
}
JS
}

# Curator video uploads that failed, or that nothing is moving: a transcode
# whose lease ran out (its worker died), or one queued for an hour. A photo is
# processed while its upload waits, so it has no job here. The uploader is left
# out; the error is the one the site shows on the job's own status page.
cmd_media_jobs() {
  banner "Failed or stuck video jobs (latest 50)"
  checked crr_error "media-jobs" -- compose exec -T web node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const now = new Date().toISOString();
const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const rows = db.prepare(`
  SELECT id, state, retry_count, created_at, updated_at, last_attempted_at, lease_expires_at, last_error
  FROM media_jobs
  WHERE state = 'failed'
     OR (state = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at < @now))
     OR (state = 'pending_transcode' AND updated_at < @hourAgo)
  ORDER BY created_at DESC, id
  LIMIT 50
`).all({ now, hourAgo });
for (const r of rows) {
  console.log(`${r.state === 'failed' ? 'FAILED' : 'STUCK '} ${r.id} ${r.state} retries=${r.retry_count}`
    + ` created=${r.created_at} updated=${r.updated_at} attempted=${r.last_attempted_at ?? '-'}`
    + ` lease-until=${r.lease_expires_at ?? '-'} error=${(r.last_error ?? '-').replace(/\s+/g, ' ').slice(0, 300)}`);
}
if (rows.length === 0) console.log('No failed or stuck video job.');
const open = db.prepare("SELECT COUNT(*) n FROM media_jobs WHERE state = 'pending_upload' AND expires_at < ?").get(now).n;
if (open > 0) console.log(`${open} upload(s) were started and never finished; their time has run out.`);
JS
}

cmd_rate_limit_status() {
  # Process-local in-memory rate-limit buckets aren't persisted to the DB
  # (rateLimitService.ts uses a Map<string, Bucket>). They reset on container
  # restart. There is no on-host inspection; this command reports the design
  # so operators don't waste time looking for a table that doesn't exist.
  # If a future implementation moves rate-limits to a persisted table, this
  # command becomes the inspection surface.
  banner "rate-limit buckets (in-memory; no persisted state to query)"
  cat <<'EOF'
Rate-limit state lives in process memory (rateLimitService.ts: const buckets
= new Map<string, Bucket>()). Buckets reset on container restart. There is
no per-key persistence to inspect.

Common keys:
  hpclaim:<member_id>                 per member (historical-person claim;
                                      hp_claim_rate_limit_max_per_member, 5)
  hpclaim-ip:<ip>                     per IP (hp_claim_rate_limit_max_per_ip, 30)
  hpclaim-target:<person_id>          per claimed record (the per-member max)
  hpclaim-view:<member_id>            claim page openings per member
                                      (hp_claim_view_rate_limit_max_per_member, 60)
  hpclaim-view-ip:<ip>                claim page openings per IP
                                      (hp_claim_view_rate_limit_max_per_ip, 60)
                                      window: hp_claim_rate_limit_window_minutes, 60
  verify-resend:<email_normalized>    3/hr per email (verify resend)
  login:<...>                         login attempt limit (see env-config tests)

To diagnose "why did X get rate-limited?": container-restart resets all
buckets immediately. To diagnose "is X at the limit right now?": no
inspection possible without code change.
EOF
}

cmd_job_runs() {
  # SYS-job lifecycle inspection. The AP expiry worker writes a row per pass;
  # operator checks here to confirm the worker is alive and not silently
  # failing. A missing recent row means the worker isn't running; a 'failed'
  # status means the work threw and the operator needs to chase the error.
  local job_filter="${1:-}"
  # With --within-hours, a check rather than a listing: exits 3 unless a run of
  # the named job started within that many hours and succeeded, so a sitting
  # can read that a daily job is running on this host.
  # With --since, the same check from a fixed time: a run started at or after
  # it, so a sitting can read that a nightly job ran after its own acts.
  if [[ "${2:-}" == --within-hours || "${2:-}" == --since ]]; then
    local hours="" since_iso=""
    if [[ "$2" == --within-hours ]]; then
      hours="${3:-}"
      [[ "$job_filter" =~ ^[A-Za-z0-9_]+$ && "$hours" =~ ^[1-9][0-9]{0,3}$ ]] \
        || { echo "usage: job-runs <job-name> --within-hours <1-9999> | --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
      banner "system_job_runs: a succeeded ${job_filter} run started within ${hours}h"
    else
      since_iso="${3:-}"
      [[ "$job_filter" =~ ^[A-Za-z0-9_]+$ && "$since_iso" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
        || { echo "usage: job-runs <job-name> --within-hours <1-9999> | --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
      banner "system_job_runs: a succeeded ${job_filter} run started since ${since_iso}"
    fi
    # Every value passed a strict pattern above, so each is safe inside the
    # JavaScript it is written into.
    { printf "const JOB = '%s';\nconst HOURS = %d;\nconst SINCE_ISO = '%s';\n" "$job_filter" "${hours:-0}" "$since_iso"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const since = SINCE_ISO ? Date.parse(SINCE_ISO) : Date.now() - HOURS * 3600 * 1000;
const window = SINCE_ISO ? `since ${SINCE_ISO}` : `within ${HOURS}h`;
const rows = db.prepare(`SELECT status, started_at, finished_at FROM system_job_runs WHERE job_name = ? ORDER BY started_at DESC LIMIT 50`).all(JOB)
  .filter(r => Date.parse(r.started_at) >= since);
for (const r of rows) console.log(`RUN ${r.status} started ${r.started_at} finished ${r.finished_at ?? 'never'}`);
const ok = rows.filter(r => r.status === 'succeeded');
if (ok.length === 0) {
  console.log(`NO SUCCEEDED ${JOB} RUN started ${window}: the job has not run on this host in that time, or every run failed.`);
  process.exit(3);
}
console.log(`JOB RUN OK: ${JOB} succeeded at ${ok[0].started_at}, ${window}`);
JS
    } | node_run
    return
  fi
  banner "system_job_runs (latest 10${job_filter:+ for $job_filter})"
  node_with JOB_FILTER="$job_filter" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const filter = process.env.JOB_FILTER || '';
const sql = filter
  ? `SELECT id, job_name, status, started_at, finished_at, substr(last_error,1,80) err
     FROM system_job_runs WHERE job_name = ? ORDER BY started_at DESC LIMIT 10`
  : `SELECT id, job_name, status, started_at, finished_at, substr(last_error,1,80) err
     FROM system_job_runs ORDER BY started_at DESC LIMIT 10`;
const rows = filter ? db.prepare(sql).all(filter) : db.prepare(sql).all();
console.log(rows);
JS
}

# A UTC time as the sitting writes it, the only shape a check writes into the
# JavaScript it runs.
ISO_UTC_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
# The same time with milliseconds, the shape the database stamps rows with, so
# a text comparison counts a row written in that very second: "...:00.500Z"
# sorts before "...:00Z" but after "...:00.000Z".
with_ms() { printf '%s' "${1%Z}.000Z"; }

cmd_onboarding() {
  # A check, not a listing. --since: a member registered at /register since
  # the time (a password, not a persona) is verified and through the sign-up
  # wizard, as the first administrator must be before the claim. --admins:
  # every living administrator is through the wizard and linked to their
  # historical record, which the wizard's claim task resolves. Exits 3 when
  # not proved.
  local mode="${1:-}" since_iso="${2:-}"
  case "$mode" in
    --since) [[ "$since_iso" =~ $ISO_UTC_RE ]] || { echo "usage: onboarding --since <YYYY-MM-DDTHH:MM:SSZ> | --admins" >&2; exit 2; } ;;
    --admins) [[ $# -eq 1 ]] || { echo "usage: onboarding --since <YYYY-MM-DDTHH:MM:SSZ> | --admins" >&2; exit 2; } ;;
    *) echo "usage: onboarding --since <YYYY-MM-DDTHH:MM:SSZ> | --admins" >&2; exit 2 ;;
  esac
  banner "members: onboarding ${mode#--}${since_iso:+ since ${since_iso}}"
  # The mode is one of two literals and the time passed the strict pattern.
  { printf "const MODE = '%s';\nconst SINCE_ISO = '%s';\n" "${mode#--}" "${since_iso:+$(with_ms "$since_iso")}"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const onboarded = db.prepare(`SELECT 1 FROM members_onboarded WHERE id = ?`);
if (MODE === 'since') {
  const rows = db.prepare(`SELECT id, created_at, email_verified_at FROM members_active
      WHERE is_system = 0 AND password_hash IS NOT NULL AND id NOT LIKE 'member_persona_%'
        AND created_at >= ? ORDER BY created_at`).all(SINCE_ISO);
  let ok = 0;
  for (const r of rows) {
    const done = !!onboarded.get(r.id);
    console.log(`MEMBER ${r.id} registered ${r.created_at} verified ${r.email_verified_at ?? 'no'} onboarded ${done ? 'yes' : 'no'}`);
    if (r.email_verified_at && done) ok++;
  }
  if (ok === 0) {
    console.log(`NO MEMBER registered since ${SINCE_ISO} is both verified and through the sign-up wizard.`);
    process.exit(3);
  }
  console.log(`ONBOARDING OK: ${ok} member(s) registered since ${SINCE_ISO} verified and through the wizard`);
} else {
  const admins = db.prepare(`SELECT id, historical_person_id FROM members_active
      WHERE is_admin = 1 AND is_deceased = 0 AND is_system = 0 ORDER BY id`).all();
  let bad = 0;
  for (const a of admins) {
    const done = !!onboarded.get(a.id);
    console.log(`ADMIN ${a.id} onboarded ${done ? 'yes' : 'no'} historical_person ${a.historical_person_id ?? 'none'}`);
    if (!done || !a.historical_person_id) bad++;
  }
  if (admins.length === 0 || bad > 0) {
    console.log(admins.length === 0
      ? 'NO ADMINISTRATOR holds the role on this host.'
      : `${bad} ADMINISTRATOR(S) not through the wizard or not linked to a historical record.`);
    process.exit(3);
  }
  console.log(`ONBOARDING OK: ${admins.length} administrator(s) through the wizard and linked to their historical record`);
}
JS
  } | node_run
}

cmd_login_capable() {
  # The rebuild guard's own count of sign-in-capable accounts that are not
  # personas, held to the same pre-launch allowance of 3, so the sitting reads
  # before the rebuild whether the rebuild will refuse. The query is the
  # guard's, word for word; a test holds the two equal.
  [[ $# -eq 0 ]] || { echo "usage: login-capable" >&2; exit 2; }
  banner "members: sign-in-capable accounts that are not personas"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const n = db.prepare("SELECT COUNT(*) FROM members WHERE password_hash IS NOT NULL AND id NOT LIKE 'member_persona_%';").pluck().get();
if (n > 3) {
  console.log(`LOGIN-CAPABLE OVER: ${n} sign-in-capable non-persona accounts, over the pre-launch allowance of 3; the rebuild refuses.`);
  process.exit(3);
}
console.log(`LOGIN-CAPABLE OK: ${n} sign-in-capable non-persona account(s), within the pre-launch allowance of 3`);
JS
}

cmd_topic_routes() {
  # A check: every area's work-queue digest is switched on. The site reads an
  # unset switch as off, and so does this. Exits 3 naming each area that is
  # off; a test holds the list of areas to the site's own.
  [[ $# -eq 0 ]] || { echo "usage: topic-routes" >&2; exit 2; }
  banner "system_config_current: the area digest switches"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const read = db.prepare('SELECT value_json FROM system_config_current WHERE config_key = ?').pluck();
const off = [];
for (const area of ['finance', 'membership', 'platform', 'sanctioning', 'freestyle', 'moderation']) {
  const value = read.get('work_queue_topic_route_' + area);
  console.log(`ROUTE ${area} ${value === '1' ? 'on' : 'off'}`);
  if (value !== '1') off.push(area);
}
if (off.length > 0) {
  console.log(`TOPIC ROUTES: ${off.length} area digest(s) off.`);
  process.exit(3);
}
console.log('TOPIC ROUTES OK: every area digest is on');
JS
}

cmd_curation_walk() {
  # A check: the production half of the video-curation walk, read from what
  # its acts left in the database rather than from the walker's word. Since the
  # time: an uploaded video reached a finished transcode (its upload record is
  # written only then) and was deleted, and is no longer stored; and a YouTube
  # item was added and then edited, and still stands, active. The audit rows
  # and the items share one database, so after a deploy or a restore the same
  # read also proves the item came through with its edit, and the deleted
  # upload did not come back. Exits 3 when not proved.
  local since_iso="${2:-}"
  [[ "${1:-}" == --since && "$since_iso" =~ $ISO_UTC_RE && $# -eq 2 ]] \
    || { echo "usage: curation-walk --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
  banner "curated media: the video-curation walk since ${since_iso}"
  # The time passed the strict pattern above.
  { printf "const SINCE_ISO = '%s';\n" "$(with_ms "$since_iso")"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const audits = (action) => db.prepare(`SELECT entity_id, occurred_at,
    json_extract(metadata_json, '$.mediaId') AS media_id,
    json_extract(metadata_json, '$.mediaType') AS media_type,
    json_extract(metadata_json, '$.videoPlatform') AS platform
  FROM audit_entries WHERE action_type = ? AND occurred_at >= ? ORDER BY occurred_at, id`).all(action, SINCE_ISO);
const item = db.prepare(`SELECT media_type, video_platform, moderation_status FROM media_items WHERE id = ?`);
const deleted = audits('media.curated_deleted');
let uploadOk = false;
for (const u of audits('media.curated_uploaded').filter((r) => r.media_type === 'video')) {
  const del = deleted.find((d) => d.media_id === u.entity_id && d.occurred_at >= u.occurred_at);
  const stored = !!item.get(u.entity_id);
  console.log(`UPLOAD ${u.entity_id} transcoded ${u.occurred_at} deleted ${del ? del.occurred_at : 'no'} still stored ${stored ? 'yes' : 'no'}`);
  if (del && !stored) uploadOk = true;
}
const edits = audits('media.curated_url_reference_edited');
let youtubeOk = false;
for (const a of audits('media.curated_url_reference_added').filter((r) => r.platform === 'youtube')) {
  const edit = edits.find((e) => e.media_id === a.media_id && e.occurred_at >= a.occurred_at);
  const row = item.get(a.media_id);
  const standing = !!row && row.media_type === 'video' && row.video_platform === 'youtube' && row.moderation_status === 'active';
  console.log(`YOUTUBE ${a.media_id} added ${a.occurred_at} edited ${edit ? edit.occurred_at : 'no'} standing ${standing ? 'yes' : 'no'}`);
  if (edit && standing) youtubeOk = true;
}
if (!uploadOk) console.log(`NO UPLOADED VIDEO since ${SINCE_ISO} both finished its transcode and was deleted.`);
if (!youtubeOk) console.log(`NO YOUTUBE ITEM added since ${SINCE_ISO} was edited and still stands.`);
if (!uploadOk || !youtubeOk) process.exit(3);
console.log(`CURATION WALK OK: an upload transcoded and deleted, and a YouTube item added, edited and standing, since ${SINCE_ISO}`);
JS
  } | node_run
}

cmd_claimable_player() {
  # One old account the data-rights proof may claim and then delete on staging:
  # unclaimed, not deceased, in neither honor group (whose name and deletion
  # rules differ), with a name an account can be registered under, and whose
  # past player has an event result to read afterwards. Prints the account's id
  # and never the name; exits 3 when there is none.
  [[ $# -eq 0 ]] || { echo "usage: claimable-player" >&2; exit 2; }
  banner "legacy_members: an unclaimed past player"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const rows = db.prepare(`
  SELECT lm.legacy_member_id AS id,
    COALESCE(NULLIF(TRIM(lm.real_name), ''), NULLIF(TRIM(hp.person_name), ''), NULLIF(TRIM(lm.display_name), '')) AS name
  FROM legacy_members AS lm
  JOIN historical_persons AS hp ON hp.legacy_member_id = lm.legacy_member_id
  WHERE lm.claimed_by_member_id IS NULL AND lm.is_hof = 0 AND lm.is_bap = 0
    AND hp.hof_member = 0 AND hp.bap_member = 0 AND hp.is_deceased = 0
    AND EXISTS (SELECT 1 FROM event_result_entry_participants AS erp WHERE erp.historical_person_id = hp.person_id)
    AND NOT EXISTS (SELECT 1 FROM members AS m WHERE m.historical_person_id = hp.person_id)
  ORDER BY lm.legacy_member_id`).all();
const usable = rows.find((r) => /^[A-Za-z0-9_-]{1,64}$/.test(r.id)
  && (r.name ?? '').split(/\s+/).filter(Boolean).length >= 2 && !/\d/.test(r.name));
if (!usable) {
  console.log('NO CLAIMABLE PLAYER: no unclaimed old account of a past player fits the data-rights proof.');
  process.exit(3);
}
console.log(`CLAIMABLE ${usable.id}`);
JS
}

cmd_admin_login_hash() {
  # Whether a living administrator signs in with the address whose SHA-256 is
  # given. The suppression-removal script asks this before it lifts suppression
  # from an administrator's address, so the address itself never reaches this
  # host: only its digest, compared with the digest of each living
  # administrator's normalised sign-in address. Exits 0 on a match and 3 on none;
  # prints no address either way.
  [[ "${1:-}" =~ ^[0-9a-f]{64}$ && $# -eq 1 ]] \
    || { echo "usage: admin-login-hash <sha256 of the lower-cased address>" >&2; exit 2; }
  banner "members: is this a living administrator's sign-in address"
  { printf "const WANTED = '%s';\n" "$1"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const { createHash } = require('crypto');
const rows = db.prepare(`SELECT login_email_normalized FROM members_active
    WHERE is_admin = 1 AND is_deceased = 0 AND login_email_normalized IS NOT NULL`).pluck().all();
const match = rows.some((a) => createHash('sha256').update(a).digest('hex') === WANTED);
console.log(match ? 'ADMIN-LOGIN MATCH' : 'ADMIN-LOGIN NO MATCH');
process.exit(match ? 0 : 3);
JS
  } | node_run
}

cmd_reconciliation_issues() {
  # A check: the nightly reconciliation raised no issue since the time, and
  # none is outstanding. Exits 3 otherwise, listing each.
  [[ "${1:-}" == --since && "${2:-}" =~ $ISO_UTC_RE && $# -eq 2 ]] \
    || { echo "usage: reconciliation-issues --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
  banner "reconciliation_issues raised since $2 or outstanding"
  { printf "const SINCE_ISO = '%s';\n" "$(with_ms "$2")"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const rows = db.prepare(`SELECT id, issue_type, status, created_at FROM reconciliation_issues
    WHERE created_at >= ? OR status = 'outstanding' ORDER BY created_at, id`).all(SINCE_ISO);
for (const r of rows) console.log(`ISSUE ${r.id} ${r.issue_type} ${r.status} raised ${r.created_at}`);
if (rows.length > 0) {
  console.log(`RECONCILIATION ISSUES: ${rows.length} raised since ${SINCE_ISO} or outstanding.`);
  process.exit(3);
}
console.log(`RECONCILIATION OK: no issue raised since ${SINCE_ISO}, and none outstanding`);
JS
  } | node_run
}

cmd_payment_flows() {
  # What one Stripe flow left in the payment tables since a time (each a
  # test-mode flow except live-canary, the one real-money donation):
  # one "CHECK PASS|FAIL <claim>" line per claim, "ID <kind> <value>" lines
  # naming the Stripe objects the workstation then reads from Stripe, and a
  # verdict. Exits 3 unless every claim holds. Each claim reads the rows the
  # platform wrote when Stripe's events arrived, so a pass proves the flow
  # reached the platform, not only that someone clicked through it.
  local flow="${1:-}"
  case "$flow" in
    one-time|recurring-signup|renewal|dunning|cancellation|refunds|dispute|registration|registration-withdrawn|registration-expired|checkout-expired|settled|live-canary|key-reload|kill-switch) ;;
    *) echo "usage: payment-flows <flow> --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2 ;;
  esac
  [[ "${2:-}" == --since && "${3:-}" =~ $ISO_UTC_RE && $# -eq 3 ]] \
    || { echo "usage: payment-flows <flow> --since <YYYY-MM-DDTHH:MM:SSZ>" >&2; exit 2; }
  local since_iso="$3" web_started=""
  if [[ "$flow" == key-reload ]]; then
    # When the web service last started, to the second, read from docker on
    # the host: a key reloaded without a restart leaves it before the time.
    local cid
    cid="$(compose ps -q web)"
    [[ "$cid" =~ ^[0-9a-f]{12,64}$ ]] || { echo "CHECK FAIL the web container could be found"; echo "PAYMENT FLOW key-reload NOT PROVED"; exit 3; }
    web_started="$(sudo docker inspect -f '{{.State.StartedAt}}' "$cid")"
    web_started="${web_started%%.*}"; web_started="${web_started%Z}Z"
    [[ "$web_started" =~ $ISO_UTC_RE ]] || { echo "CHECK FAIL the web container's start time could be read"; echo "PAYMENT FLOW key-reload NOT PROVED"; exit 3; }
  fi
  banner "payment-flows ${flow} since ${since_iso}"
  # The flow is one of the literals above and both times passed the strict
  # pattern, so each is safe inside the JavaScript it is written into.
  { printf "const FLOW = '%s';\nconst SINCE = '%s';\nconst WEB_STARTED = '%s';\n" "$flow" "$(with_ms "$since_iso")" "$web_started"; cat <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const all = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
let failed = 0;
const check = (ok, claim) => { console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${claim}`); if (!ok) failed++; };
const id = (kind, value) => { if (value) console.log(`ID ${kind} ${value}`); };
// A donor's note is their own words, so only its hash leaves the host: enough
// for the workstation to prove Stripe carries the same text, and nothing more.
const noteHash = (note) => require('node:crypto').createHash('sha256').update(note, 'utf8').digest('hex');
const meta = (row) => { try { return JSON.parse(row.metadata_json || '{}'); } catch { return {}; } };
const audits = (action) => all(`SELECT * FROM audit_entries WHERE action_type = ? AND occurred_at >= ? ORDER BY occurred_at, id`, action, SINCE);
const grants = (paymentId) => one(`SELECT COUNT(*) n FROM member_tier_grants WHERE related_payment_id = ?`, paymentId).n;
const paymentsSince = (where, ...a) => all(`SELECT * FROM payments WHERE created_at >= ? AND ${where} ORDER BY created_at, id`, SINCE, ...a);
const subsSince = (where, ...a) => all(`SELECT * FROM recurring_donation_subscriptions WHERE created_at >= ? AND ${where} ORDER BY created_at, id`, SINCE, ...a);
const subTransitions = (subId) => all(`SELECT * FROM recurring_donation_subscription_transitions WHERE recurring_subscription_id = ? ORDER BY occurred_at, id`, subId);
// The longest note the donation form accepts; a test holds it equal to the
// service's own limit.
const DONATION_NOTE_MAX_CHARS = 500;

switch (FLOW) {
  case 'one-time': {
    const memberships = paymentsSince(`payment_type = 'membership' AND status = 'succeeded'`);
    check(memberships.length > 0, 'a membership purchase succeeded');
    check(memberships.every((p) => grants(p.id) === 1), 'each succeeded membership purchase granted its tier exactly once');
    const unsettled = paymentsSince(`status IN ('failed','canceled')`);
    check(unsettled.length > 0, 'a declined or cancelled checkout left a payment that did not settle');
    check(unsettled.every((p) => grants(p.id) === 0), 'no payment that did not settle granted a tier');
    const retried = all(`SELECT DISTINCT p.id FROM payments p JOIN payment_status_transitions t ON t.payment_id = p.id
        WHERE p.created_at >= ? AND p.status = 'succeeded' AND t.event_type = 'payment_intent.payment_failed'
          AND t.from_status = 'pending' AND t.to_status = 'pending'`, SINCE);
    check(retried.length > 0, 'a declined card then a second card in one checkout ended succeeded, the decline in the transition ledger');
    const switched = all(`SELECT a.member_id FROM payments a JOIN payments b ON b.member_id = a.member_id
        WHERE a.payment_type = 'membership' AND b.payment_type = 'membership' AND a.created_at >= ?
          AND a.status = 'canceled' AND b.created_at > a.created_at
          AND COALESCE(b.purchased_tier_status, '') <> COALESCE(a.purchased_tier_status, '')`, SINCE);
    check(switched.length > 0, 'a member who left a checkout went on to choose another tier');
    const donations = paymentsSince(`payment_type = 'donation' AND recurring_subscription_id IS NULL AND status = 'succeeded'`);
    const noted = donations.filter((p) => p.descriptor === 'Donation' && (p.donation_note ?? '') !== '');
    check(noted.length > 0, 'a one-time donation with a note succeeded, described as Donation');
    check(donations.some((p) => (p.donation_note ?? '').length === DONATION_NOTE_MAX_CHARS), `a donation note of the maximum ${DONATION_NOTE_MAX_CHARS} characters was accepted`);
    id('MEMBERSHIP_SESSION', memberships[0]?.stripe_checkout_session_id);
    id('DONATION_SESSION', noted[0]?.stripe_checkout_session_id);
    break;
  }
  case 'recurring-signup': {
    const subs = subsSince(`status = 'active' AND stripe_subscription_id IS NOT NULL`)
      .filter((s) => (s.donation_note ?? '') !== '');
    const own = subs.filter((s) => {
      const m = one(`SELECT stripe_customer_id FROM members WHERE id = ?`, s.member_id);
      return m && m.stripe_customer_id && m.stripe_customer_id === s.stripe_customer_id;
    });
    check(own.length > 0, 'a recurring donation with a note is active, carrying the Stripe subscription id and the member customer id');
    id('SUBSCRIPTION', own[0]?.stripe_subscription_id);
    if (own[0]) id('NOTE_SHA256', noteHash(own[0].donation_note));
    break;
  }
  case 'renewal': {
    const renewed = subsSince(`stripe_subscription_id IS NOT NULL`).map((s) => ({
      s,
      paid: all(`SELECT * FROM payments WHERE recurring_subscription_id = ? AND status = 'succeeded' AND stripe_invoice_id IS NOT NULL ORDER BY created_at, id`, s.id),
    })).filter((x) => new Set(x.paid.map((p) => p.stripe_invoice_id)).size >= 2);
    check(renewed.length > 0, 'a subscription booked its signup and its renewal as two payment rows, one per invoice');
    const r = renewed[0];
    const latest = r ? r.paid[r.paid.length - 1] : null;
    check(!!latest?.stripe_payment_intent_id, 'the renewal row records the payment intent that settled it');
    check(!!r && r.paid.every((p) => p.currency === latest.currency), 'both rows are in one currency');
    // Both watermarks are the provider's event times, written as UTC text.
    check(!!r && r.s.last_stripe_event_created !== null && latest.last_stripe_event_created !== null
      && r.s.last_stripe_event_created >= latest.last_stripe_event_created,
      "the subscription's event watermark advanced to the renewal");
    id('SUBSCRIPTION', r?.s.stripe_subscription_id);
    if (r?.s.donation_note) id('NOTE_SHA256', noteHash(r.s.donation_note));
    id('RENEWAL_INVOICE', latest?.stripe_invoice_id);
    id('RENEWAL_CURRENCY', latest?.currency);
    id('RENEWAL_INTENT', latest?.stripe_payment_intent_id);
    break;
  }
  case 'dunning': {
    const dunned = subsSince(`1 = 1`).filter((s) => {
      const t = subTransitions(s.id);
      const failedAt = t.findIndex((x) => x.lifecycle_event_code === 'charge_failed' && x.new_status === 'past_due');
      return failedAt >= 0 && t.slice(failedAt + 1).some((x) => x.new_status === 'canceled');
    });
    check(dunned.length > 0, 'a subscription went past due on its first failed charge, then canceled when Stripe gave up');
    const s = dunned[0];
    check(!!s && one(`SELECT COUNT(*) n FROM work_queue_items WHERE task_type = 'recurring_donation_charge_declined' AND entity_type = 'recurring_donation_subscription' AND entity_id = ?`, s.id).n > 0,
      'the declined charge raised a work-queue item');
    check(!!s && audits('payment.recurring_donation_canceled').some((a) => a.entity_id === s.id && meta(a).member_requested === false),
      'the cancellation is recorded as Stripe ending it, not as the member asking');
    check(!!s && one(`SELECT status FROM recurring_donation_subscriptions WHERE id = ?`, s.id).status === 'canceled',
      "the subscription reads canceled, so the member's past-due item has cleared");
    break;
  }
  case 'cancellation': {
    const requested = all(`SELECT DISTINCT recurring_subscription_id FROM recurring_donation_subscription_transitions
        WHERE occurred_at >= ? AND lifecycle_event_code = 'cancel_requested' AND event_type = 'platform.cancel_requested'`, SINCE)
      .map((r) => one(`SELECT * FROM recurring_donation_subscriptions WHERE id = ?`, r.recurring_subscription_id));
    const pending = requested.filter((s) => s && s.status === 'active' && s.is_cancel_at_period_end === 1);
    check(pending.length > 0, 'a cancellation at period end set the flag while the subscription row stayed active');
    for (const s of pending) id('CANCEL_AT_PERIOD_END', s.stripe_subscription_id);
    const updates = audits('payment.recurring_donation_updated');
    const flagged = (a, from, to) => Number(meta(a).old_cancel_at_period_end) === from && Number(meta(a).new_cancel_at_period_end) === to;
    check(updates.some((a) => updates.some((b) => b.entity_id === a.entity_id && flagged(a, 0, 1) && flagged(b, 1, 0) && b.occurred_at >= a.occurred_at)),
      'the Dashboard setting and then clearing the cancellation flag reached the subscription row');
    const paused = updates.filter((a) => meta(a).collection_paused === true);
    check(paused.some((a) => one(`SELECT COUNT(*) n FROM work_queue_items WHERE task_type = 'recurring_donation_paused' AND entity_id = ?`, a.entity_id).n > 0),
      'pausing collection in the Dashboard raised a work-queue item');
    break;
  }
  case 'refunds': {
    const partial = audits('payment.partially_refunded');
    const p = partial.length ? one(`SELECT * FROM payments WHERE id = ?`, partial[0].entity_id) : null;
    check(!!p && p.status === 'succeeded', 'a partial refund left its payment succeeded, never refunded');
    check(!!p && one(`SELECT COUNT(*) n FROM work_queue_items WHERE task_type = 'partial_refund_review' AND entity_id = ?`, p.id).n === 1,
      'the partial refund raised exactly one review item');
    check(!!p && partial.filter((a) => a.entity_id === p.id).length === 1, 'the partial refund wrote exactly one audit row');
    const full = audits('payment.refunded');
    const q = full.length ? one(`SELECT * FROM payments WHERE id = ?`, full[0].entity_id) : null;
    check(!!q && q.status === 'refunded', 'a full refund reads refunded');
    check(!!q && one(`SELECT COUNT(*) n FROM payment_status_transitions WHERE payment_id = ? AND to_status = 'refunded'`, q.id).n > 0,
      'the full refund is in the transition ledger');
    check([p, q].some((x) => x && x.recurring_subscription_id && x.stripe_invoice_id),
      'a renewal charge\'s refund is booked on its renewal row');
    id('PARTIAL_CHARGE', partial[0] ? meta(partial[0]).stripe_charge_id : null);
    id('FULL_CHARGE', full[0] ? meta(full[0]).stripe_charge_id : null);
    break;
  }
  case 'dispute': {
    const opened = audits('payment.dispute_opened');
    const closed = audits('payment.dispute_closed');
    const d = opened.find((a) => closed.some((c) => c.entity_id === a.entity_id));
    check(!!d, 'a dispute raised an audit entry when it opened and another when it closed');
    const m = d ? meta(d) : {};
    check(!!d && !!m.stripe_charge_id && !!m.stripe_payment_intent_id && Number.isInteger(m.amount_cents),
      'the dispute entries carry the Stripe ids and the amount');
    check(!!d && one(`SELECT COUNT(*) n FROM work_queue_items WHERE task_type = 'charge_dispute_review' AND entity_type = 'stripe_dispute' AND entity_id = ?`, d.entity_id).n > 0,
      'the dispute raised a work-queue item');
    const paid = d ? one(`SELECT status FROM payments WHERE stripe_payment_intent_id = ?`, m.stripe_payment_intent_id) : null;
    check(!!paid && paid.status === 'succeeded', 'the disputed payment still reads succeeded');
    break;
  }
  case 'registration': {
    const regs = all(`SELECT r.*, p.status pay_status, p.payment_type, e.competitor_fee_cents
        FROM registrations r JOIN payments p ON p.id = r.payment_id JOIN events e ON e.id = r.event_id
        WHERE r.registered_at >= ? AND r.status = 'confirmed'`, SINCE);
    const paid = regs.filter((r) => r.pay_status === 'succeeded' && r.payment_type === 'event_registration' && r.competitor_fee_cents > 0);
    check(paid.length > 0, 'a registration for an event with a fee is confirmed with its payment, booked as an event registration');
    const r = paid[0];
    const settled = r ? one(`SELECT MIN(transition_at) t FROM payment_status_transitions WHERE payment_id = ? AND to_status = 'succeeded'`, r.payment_id).t : null;
    check(!!r && !!settled && r.registered_at <= settled, 'the registration was made before its payment settled');
    check(!!r && one(`SELECT COUNT(*) n FROM member_tier_grants WHERE member_id = ? AND created_at >= ?`, r.member_id, SINCE).n === 0,
      'the registrant gained no tier');
    break;
  }
  case 'registration-withdrawn': {
    const withdrawn = audits('event.registration_withdrawn')
      .map((a) => one(`SELECT * FROM registrations WHERE id = ?`, meta(a).registration_id)).filter(Boolean);
    const paid = withdrawn.filter((r) => r.payment_id && r.status === 'canceled');
    check(paid.length > 0, 'a paid registration was withdrawn and reads canceled, so it is out of the participant count');
    break;
  }
  case 'registration-expired': {
    const expired = all(`SELECT id FROM registrations WHERE canceled_at >= ? AND status = 'canceled' AND cancel_reason = 'Checkout expired'`, SINCE);
    check(expired.length > 0, 'a registration left at checkout was canceled when its checkout session expired');
    break;
  }
  case 'checkout-expired': {
    const expired = all(`SELECT DISTINCT p.id FROM payments p JOIN payment_status_transitions t ON t.payment_id = p.id
        WHERE p.created_at >= ? AND p.status = 'canceled' AND t.to_status = 'canceled' AND t.event_type = 'checkout.session.expired'`, SINCE);
    check(expired.length > 0, 'a checkout left at the cancel page ended canceled when Stripe expired its session');
    break;
  }
  case 'settled': {
    const settled = paymentsSince(`status = 'succeeded'`);
    check(settled.length > 0, 'a payment made since then settled');
    const sig = one(`SELECT COALESCE(SUM(failure_count), 0) n FROM stripe_webhook_failures WHERE reason = 'signature' AND last_seen_at >= ?`, SINCE).n;
    check(sig === 0, `no delivery failed its signature check since then (${sig} did)`);
    break;
  }
  case 'live-canary': {
    // The one real-money check before launch: a single $10 one-time donation
    // with the live key, and its webhook replayed from the Dashboard. Read
    // from the platform's rows alone, so Stripe is never called with the
    // live key; the replay proves the event store, since a second booking
    // would show as a second succeeded transition.
    const gifts = paymentsSince(`payment_type = 'donation' AND recurring_subscription_id IS NULL AND status = 'succeeded'`);
    check(gifts.length === 1, `exactly one one-time donation settled since then (${gifts.length} did)`);
    const gift = gifts[0];
    check(!!gift && gift.amount_cents === 1000, `the donation is for 1000 cents (${gift ? gift.amount_cents : 'none'})`);
    check(!!gift && gift.provider_livemode === 1, 'Stripe settled the donation in live mode');
    check(!!gift && grants(gift.id) === 0, 'the donation granted no tier');
    const done = gift ? one(`SELECT COUNT(*) n FROM payment_status_transitions WHERE payment_id = ? AND to_status = 'succeeded'`, gift.id).n : 0;
    check(done === 1, `the donation was booked as settled once, the replay a duplicate (${done} settled transitions)`);
    check(!!gift && audits('payment.succeeded').filter((r) => r.entity_id === gift.id).length === 1, 'one payment.succeeded audit entry names the donation');
    check(!!gift && audits('payment.receipt_sent').some((r) => r.entity_id === gift.id), 'a receipt was sent for the donation');
    const sig = one(`SELECT COALESCE(SUM(failure_count), 0) n FROM stripe_webhook_failures WHERE reason = 'signature' AND last_seen_at >= ?`, SINCE).n;
    check(sig === 0, `no delivery failed its signature check since then (${sig} did)`);
    break;
  }
  case 'key-reload': {
    const started = paymentsSince(`stripe_checkout_session_id IS NOT NULL`);
    check(started.length > 0, 'a checkout was started since then');
    check(WEB_STARTED < SINCE, `the web service has not restarted since then (it started ${WEB_STARTED})`);
    id('SESSION', started[0]?.stripe_checkout_session_id);
    break;
  }
  case 'kill-switch': {
    const row = one(`SELECT value_json FROM system_config_current WHERE config_key = 'payments_paused'`);
    check(!!row && String(row.value_json).trim() === '1', 'payments read paused, the switch the payments-health page reads');
    const started = one(`SELECT COUNT(*) n FROM payments WHERE created_at >= ?`, SINCE).n;
    check(started === 0, `no payment was started while paused (${started} were)`);
    const inFlight = all(`SELECT DISTINCT p.id FROM payments p JOIN payment_status_transitions t ON t.payment_id = p.id
        WHERE p.created_at < ? AND t.to_status = 'succeeded' AND t.transition_at >= ?`, SINCE, SINCE);
    check(inFlight.length > 0, 'a checkout opened before the pause settled during it');
    break;
  }
}
if (failed > 0) {
  console.log(`PAYMENT FLOW ${FLOW} NOT PROVED: ${failed} claim(s) failed`);
  process.exit(3);
}
console.log(`PAYMENT FLOW ${FLOW} OK`);
JS
  } | node_run
}

cmd_ap_expiry_health() {
  # Single-purpose health gate for the AP expiry worker. Asserts a recent
  # successful pass exists (within ~26h: a day plus the daily job's two-hour
  # missed-run grace).
  # Useful as a post-deploy smoke from the operator workstation:
  #   bash scripts/host-diagnostics.sh --target staging ap-expiry-health
  banner "AP expiry worker health (SYS_Check_Active_Player_Expiry)"
  compose exec -T web node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const row = db.prepare(`
  SELECT id, status, started_at, finished_at, substr(last_error,1,200) err, substr(details_json, 1, 200) details
  FROM system_job_runs
  WHERE job_name = 'SYS_Check_Active_Player_Expiry'
  ORDER BY started_at DESC LIMIT 1
`).get();
if (!row) {
  console.error('FAIL: no SYS_Check_Active_Player_Expiry row in system_job_runs.');
  console.error('Cause: worker has not run yet, or rows were truncated.');
  process.exit(2);
}
console.log(row);
const ageMs = Date.now() - new Date(row.started_at).getTime();
const ageHours = ageMs / 3600000;
if (row.status === 'failed') {
  console.error(`FAIL: latest pass status='failed' (started_at=${row.started_at}). last_error: ${row.err}`);
  process.exit(2);
}
if (row.status === 'running' && ageHours > 1) {
  console.error(`WARN: latest pass status='running' for ${ageHours.toFixed(1)}h (likely stale; reaped on next run).`);
  process.exit(2);
}
if (row.status === 'succeeded' && ageHours > 26) {
  console.error(`FAIL: latest succeeded pass is ${ageHours.toFixed(1)}h old (interval is 24h).`);
  process.exit(2);
}
console.log(`OK: latest pass status='${row.status}', age=${ageHours.toFixed(1)}h.`);
JS
}

cmd_admin_audit() {
  local n="${1:-20}"
  banner "Recent admin audit_entries (last $n)"
  node_with N="$n" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const n = parseInt(process.env.N || '20', 10);
console.log(db.prepare(`SELECT occurred_at, action_type, entity_type, entity_id, actor_member_id, category FROM audit_entries WHERE actor_type = 'admin' ORDER BY occurred_at DESC LIMIT ?`).all(n));
JS
}

# ---------------- Performance ----------------

cmd_db_sizes() {
  banner "Per-table row counts (sorted desc)"
  node_run <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(r => r.name);
const rows = tables.map(t => ({ table: t, rows: db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c }));
rows.sort((a,b) => b.rows - a.rows);
console.table(rows);
JS
}

# One line per table group: its row count and a hash of every row's contents,
# so a deploy that must preserve those rows (a migration rehearsal) can be
# proved to have preserved them by comparing a run before with a run after.
# Rows are hashed in sorted order, so the digest follows the contents, never the
# order the database happens to return them in. A table the schema lacks is
# named in the hash, so a dropped table changes the digest too.
#
# --records-before <UTC time> adds the payment tables and the audit rows written
# up to that time, since the running site goes on writing audit rows, and names
# each migration in the ledger that is neither a numbered one nor the baseline.
cmd_table_digests() {
  local before=""
  if (( $# )); then
    [[ $# -eq 2 && "$1" == --records-before && "$2" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] \
      || { echo "usage: table-digests [--records-before <YYYY-MM-DDTHH:MM:SSZ>]" >&2; exit 2; }
    before="$2"
  fi
  banner "Row count and content digest per table group"
  node_with RECORDS_BEFORE="$before" <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
const crypto = require('crypto');
const present = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
const groups = {
  curated_media: ['gallery_external_links', 'media_items', 'media_sources', 'media_tags', 'member_galleries',
    'member_gallery_exclude_tags', 'member_gallery_tags', 'tags'],
  email_templates: ['email_templates'],
  members: ['member_tier_grants', 'members'],
  freestyle: [...present].filter(t => t.startsWith('freestyle_')).concat(['consecutive_kicks_records']).sort(),
};
const before = process.env.RECORDS_BEFORE;
if (before) {
  groups.payments = [...new Set(['payments', ...[...present].filter(t => /^(payment_|recurring_donation_|reconciliation_)/.test(t))])].sort();
  groups.audit = ['audit_entries'];
  const ledger = present.has('schema_migrations')
    ? db.prepare("SELECT filename FROM schema_migrations WHERE filename NOT GLOB '[0-9][0-9][0-9][0-9]_*' AND filename != 'baseline:schema.sql' ORDER BY filename").pluck().all() : [];
  for (const name of ledger) console.log(`LEDGER ${name}`);
}
for (const [group, tables] of Object.entries(groups)) {
  const hash = crypto.createHash('sha256');
  let rows = 0;
  for (const t of tables) {
    if (!present.has(t)) { hash.update(`${t}:absent\n`); continue; }
    const found = t === 'audit_entries'
      ? db.prepare('SELECT * FROM audit_entries WHERE occurred_at <= ?').all(before)
      : db.prepare(`SELECT * FROM "${t}"`).all();
    const lines = found.map(r => JSON.stringify(r)).sort();
    rows += lines.length;
    hash.update(`${t}:${lines.length}\n`);
    for (const l of lines) hash.update(l + '\n');
  }
  console.log(`DIGEST ${group} rows=${rows} sha256=${hash.digest('hex')}`);
}
JS
}

cmd_wal_size() {
  banner "WAL / SHM sizes on host and inside container"
  checked crr_error "wal-size: the database files at ${DB_HOST_PATH}" -- sudo ls -lh "$DB_HOST_PATH"*
  checked crr_error "wal-size: the database files inside the web container" -- \
    compose exec -T web sh -c 'ls -lh /app/db/footbag.db*'
}

cmd_split_wal_check() {
  banner "DB view comparison: host vs web vs worker"
  echo "--- HOST ---"
  checked crr_error "split-wal-check: the database files at ${DB_HOST_PATH}" -- sudo ls -lh "$DB_HOST_PATH"*
  # Read-only, so the comparison cannot itself checkpoint the WAL or create a
  # sidecar on the live database it is comparing views of.
  checked crr_error "split-wal-check: outbox by status on the host" -- \
    sudo sqlite3 -readonly "$DB_HOST_PATH" "SELECT status, COUNT(*) FROM outbox_emails GROUP BY status;"
  checked crr_error "split-wal-check: member count on the host" -- \
    sudo sqlite3 -readonly "$DB_HOST_PATH" "SELECT COUNT(*) AS members FROM members;"

  echo
  echo "--- WEB (inside container) ---"
  checked crr_error "split-wal-check: the database files inside the web container" -- \
    compose exec -T web sh -c 'ls -lh /app/db/footbag.db*'
  checked crr_error "split-wal-check: the web container's view" -- compose exec -T web node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log('outbox by status:', db.prepare('SELECT status, COUNT(*) c FROM outbox_emails GROUP BY status').all());
console.log('members:', db.prepare('SELECT COUNT(*) c FROM members').get().c);
JS

  echo
  echo "--- WORKER (inside container) ---"
  checked crr_error "split-wal-check: the database files inside the worker container" -- \
    compose exec -T worker sh -c 'ls -lh /app/db/footbag.db*'
  checked crr_error "split-wal-check: the worker container's view" -- compose exec -T worker node <<'JS'
const db = require('better-sqlite3')('/app/db/footbag.db', { readonly: true });
console.log('outbox by status:', db.prepare('SELECT status, COUNT(*) c FROM outbox_emails GROUP BY status').all());
console.log('members:', db.prepare('SELECT COUNT(*) c FROM members').get().c);
JS

  echo
  echo "Interpretation:"
  echo "  If web sees rows that worker does not, WAL sidecars live in separate"
  echo "  container overlays (file bind mount, not directory). Fix is to bind"
  echo "  the DB directory, not the DB file, in docker-compose.prod.yml."
}

# ---------------- Production readiness ----------------

cmd_tls_cert() {
  banner "TLS cert expiry for PUBLIC_BASE_URL"
  local url
  url=$(sudo awk -F= '$1=="PUBLIC_BASE_URL"{sub(/^[^=]*=/,""); print}' "$ENV_FILE" | tail -1)
  local host="${url#https://}"; host="${host#http://}"; host="${host%%/*}"
  if [[ -z "$host" ]]; then
    crr_error "tls-cert: PUBLIC_BASE_URL is not set in ${ENV_FILE}, so there is no host to read a certificate from"
    return
  fi
  echo "Host: $host"
  # s_client's handshake chatter goes to stderr and is kept only for the
  # report; x509 reads the certificate it printed.
  local errf pem rc=0
  errf="$(mktemp "${DIAG_TMP}/tls.XXXXXX")"
  pem="$(openssl s_client -servername "$host" -connect "$host:443" </dev/null 2>"$errf")" || rc=$?
  if (( rc == 0 )); then
    checked crr_error "tls-cert: reading the certificate ${host} served" -- \
      openssl x509 -noout -subject -issuer -dates <<<"$pem"
  else
    crr_error "tls-cert: TLS connection to ${host}:443 failed (exit ${rc}): $(grep -v '^[[:space:]]*$' "$errf" | tail -n 1 || [[ $? == 1 ]])"
  fi
  rm -f "$errf"
}

cmd_origin_probe() {
  banner "Fetch /health/ready via PUBLIC_BASE_URL (CloudFront → nginx → web)"
  local url
  url=$(sudo awk -F= '$1=="PUBLIC_BASE_URL"{sub(/^[^=]*=/,""); print}' "$ENV_FILE" | tail -1)
  if [[ -z "$url" ]]; then
    crr_error "origin-probe: PUBLIC_BASE_URL is not set in ${ENV_FILE}"
    return
  fi
  # --fail-with-body: a 4xx or 5xx is a failed probe, with the body still shown.
  checked crr_error "origin-probe: GET ${url%/}/health/ready" -- \
    curl -sS --fail-with-body -o - -w "\n---\nhttp_code=%{http_code}\ntime_total=%{time_total}s\n" "${url%/}/health/ready"
}

# The origin gate itself, read from the host. From outside, the firewall turns
# away a direct request before nginx sees it, so an outside read alone cannot
# tell a working gate from a firewall in front of an open one. On the host, the
# request reaches nginx with no firewall between them: its own liveness path
# must answer 200, which proves nginx is listening on that address, and then
# every other path must be closed without a response (nginx's 444, which curl
# reports as an empty reply, exit 52), with no header and with a wrong one.
# The TLS listener is read the same way when it is up; until the certificate is
# issued nothing listens on 443, which is said rather than failed.
# Exit: 0 every refusal proved; 1 any path answered, or nginx did not answer
# its liveness path.
#
# fence_closed <http code> <curl exit>: the connection closed with no response.
# curl reports nginx's 444 as an empty reply (exit 52); over TLS the close can
# also surface as a failed receive (exit 56). A refused connection (exit 7) or a
# timeout is not this: the liveness read just proved nginx listens here, so
# either would be some other fault.
fence_closed() { [[ "$1" == "000" && ( "$2" == "52" || "$2" == "56" ) ]]; }

cmd_origin_fence() {
  banner "Origin gate on this host (nginx refuses a request without the origin header)"
  local fails=0 scheme code rc url
  # A value of the right shape that cannot be the secret: the secret is 64 hex
  # characters drawn at random, never all zeros.
  local wrong="0000000000000000000000000000000000000000000000000000000000000000"
  for scheme in http https; do
    url="${scheme}://127.0.0.1"
    rc=0
    code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "${url}/nginx-healthz")" || rc=$?
    if [[ "$code" != "200" ]]; then
      if [[ "$scheme" == "https" && "$rc" == "7" ]]; then
        echo "FENCE NOTE ${url}: nothing listens on 443 yet (no origin certificate); not read"
        continue
      fi
      echo "FENCE FAIL ${url}/nginx-healthz answered ${code} (curl exit ${rc}); nginx is not answering here, so a refusal below would prove nothing"
      fails=$(( fails + 1 ))
      continue
    fi
    echo "FENCE OK   ${url}/nginx-healthz answered 200: nginx is listening"
    rc=0
    code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "${url}/health/ready")" || rc=$?
    if fence_closed "$code" "$rc"; then
      echo "FENCE OK   ${url}/health/ready with no origin header: closed without a response"
    else
      echo "FENCE FAIL ${url}/health/ready with no origin header: answered ${code} (curl exit ${rc})"
      fails=$(( fails + 1 ))
    fi
    rc=0
    code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 -H "X-Origin-Verify: ${wrong}" "${url}/health/ready")" || rc=$?
    if fence_closed "$code" "$rc"; then
      echo "FENCE OK   ${url}/health/ready with a wrong origin header: closed without a response"
    else
      echo "FENCE FAIL ${url}/health/ready with a wrong origin header: answered ${code} (curl exit ${rc})"
      fails=$(( fails + 1 ))
    fi
  done
  if (( fails > 0 )); then
    echo "FENCE VERDICT FAIL: ${fails} check(s) failed"
    crr_error "origin-fence: ${fails} check(s) failed; the FENCE FAIL lines above name them"
    exit 1
  fi
  echo "FENCE VERDICT OK"
}

cmd_nginx_test() {
  banner "nginx -t inside nginx container"
  checked crr_error "nginx-test: nginx -t" -- compose exec -T nginx nginx -t
}

# dig answers success with nothing printed for a name that has no record, and
# prints only the other name for one that points on to a name with no address, so
# the A answer passes only when it holds an address.
cmd_dns_check() {
  banner "DNS A record for PUBLIC_BASE_URL"
  local url host out="${DIAG_TMP}/dig.out" errs="$CRR_ERRORS"
  url=$(sudo awk -F= '$1=="PUBLIC_BASE_URL"{sub(/^[^=]*=/,""); print}' "$ENV_FILE" | tail -1)
  host="${url#https://}"; host="${host#http://}"; host="${host%%/*}"
  if [[ -z "$host" ]]; then
    crr_error "dns-check: PUBLIC_BASE_URL is not set in ${ENV_FILE}, so there is no name to look up"
    return
  fi
  checked crr_error "dns-check: dig ${host} A" -- dig +short "$host" A > "$out"
  cat "$out"
  if (( CRR_ERRORS == errs )) && ! grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}$' "$out"; then
    crr_error "dns-check: ${host} has no A record that reaches an address, so no visitor on IPv4 can find the site"
  fi
  errs="$CRR_ERRORS"
  checked crr_error "dns-check: dig ${host} AAAA" -- dig +short "$host" AAAA > "$out"
  cat "$out"
  if (( CRR_ERRORS == errs )) && ! grep -qE '^[0-9a-fA-F:.]*:[0-9a-fA-F:.]*$' "$out"; then
    echo "(note: no AAAA record; visitors reach ${host} over IPv4 only)"
  fi
}

# ---------------- Rollback visibility ----------------

# Only systemd's own lines are read: compose prints "Container ... Started" into
# the same journal, which would crowd out the service's. The service is a
# oneshot, so systemd logs its start as "Finished", never "Started", and a start
# that failed as "Failed". The count applies after the filter.
cmd_deploy_history() {
  local n out="${DIAG_TMP}/unit.log" found
  n="$(line_count "${1:-20}" "deploy-history")" || return 2
  banner "Last $n starts, stops and failures of footbag.service (from journalctl)"
  if ! sudo journalctl -u footbag.service --no-pager --output=short-iso > "$out" 2>&1; then
    crr_error "deploy-history: journalctl failed: $(tail -n 1 "$out")"
    return 0
  fi
  found="$(grep -E ' systemd\[[0-9]+\]: ' "$out" \
    | grep -E 'Started|Finished|Stopped|Deactivated|Failed|process exited|repeated too quickly' \
    | tail -n "$n" || [[ $? == 1 ]])"
  printf '%s\n' "${found:-(the journal keeps no start, stop or failure of footbag.service)}"
}

cmd_previous_release() {
  banner "Live install"
  checked crr_error "previous-release: ${LIVE_DIR}" -- sudo ls -ld "$LIVE_DIR"
  banner "What it was deployed from"
  checked crr_error "previous-release: ${LIVE_DIR}/deployed-from" -- sudo cat "${LIVE_DIR}/deployed-from"
  banner "Upload directories, one per account that has deployed"
  # Every deploy uploads into the connecting account's home before the
  # promotion, the shared account's or a dev-and-tester's named one, so this is
  # a glob rather than a path, and naming one would name whichever account it
  # was written for.
  # No upload directory is an answer (every account has cleaned up), so only a
  # failure other than an unmatched glob is reported.
  local dirs=() d
  for d in /home/*/footbag-release; do
    sudo test -d "$d" && dirs+=("$d")
  done
  if (( ${#dirs[@]} == 0 )); then
    echo "(none)"
  else
    checked crr_warn "previous-release: the upload directories" -- sudo ls -ld "${dirs[@]}"
  fi
}

# ---------------- State-change (force-tick only) ----------------

cmd_force_tick() {
  # Staging only: a forced drain sends real mail to real recipients, which on
  # production is the scheduler's job alone. Anything but a host recording
  # exactly staging is refused, so an unread environment never reads as safe.
  if [[ "$HOST_ENV" != "staging" ]]; then
    echo "REFUSING: force-tick runs only on staging; this host records FOOTBAG_ENV='${HOST_ENV}'. Nothing was run." >&2
    exit 1
  fi
  if [[ "${1:-}" != "-y" ]]; then
    echo "force-tick will trigger an immediate outbox drain inside the web container."
    echo "This performs real SES send attempts on pending rows and flips their status."
    echo "Re-run with -y to confirm:   bash scripts/host-diagnostics.sh --target staging force-tick -y"
    exit 1
  fi
  banner "force-tick: operationsPlatformService.runEmailWorker()"
  node_run <<'JS'
(async () => {
  const svc = require('/app/dist/services/operationsPlatformService').operationsPlatformService;
  const result = await svc.runEmailWorker();
  console.log(result);
})().catch(e => { console.error(e); process.exit(1); });
JS
}

# ---------------- Help ----------------

cmd_help() {
  cat <<'HELP'
host diagnostics: subcommands (bash scripts/host-diagnostics.sh --target <env> <subcommand>)

  Runtime
    status                   docker compose ps
    containers               every compose container, exited ones too, with its
                             state, health, restart count, exit code, whether
                             the kernel killed it for memory, and the engine's
                             error
    health                   GET /health/live and /health/ready
    time                     host and container UTC
    clock                    is the host clock synchronized: timedatectl, chrony tracking and sources
    journal <unit> [n]       last n journal lines (default 100) of footbag-container-monitor.service,
                             footbag-backup.service, footbag-backup.timer,
                             footbag-restore-test.service,
                             footbag-burst-monitor.service, certbot-renew.service,
                             docker.service or sshd.service; sudo lines are
                             counted, never printed
    oom-kills [n]            last n kernel lines (default 20) on processes killed
                             for memory; exit 3 if no kernel line is kept
    git-sha                  the deploy record: commit and uncommitted paths

  DB inspection
    db-counts                counts by key table
    outbox [email]           last 20 outbox rows (optionally filtered)
    outbox-pending           pending rows
    outbox-retrying          rows with retry_count > 0
    dead-letter              rows with status='dead_letter'
    member <email|slug>      lookup a member row
    onboarding --since <UTC time>
                             exit 3 unless a member registered since the time
                             is verified and through the sign-up wizard
    onboarding --admins      exit 3 unless every administrator is through the
                             wizard and linked to their historical record
    login-capable            exit 3 when more than 3 non-persona accounts can
                             sign in (the rebuild guard's own count)
    admin-login-hash <sha256>
                             exit 3 unless a living administrator signs in with
                             the address whose SHA-256 this is
    config [key-substr]      system_config (optionally filtered)
    topic-routes             exit 3 unless every area's digest is switched on
    curation-walk --since <UTC time>
                             exit 3 unless, since the time, an uploaded video
                             finished its transcode and was deleted, and a
                             YouTube item was added, edited and still stands
    claimable-player         one unclaimed old account of a past player, by id;
                             exit 3 if there is none
    integrity                PRAGMA integrity_check

  Logs
    worker-logs [n]          tail worker logs (default 80)
    web-logs [n]             tail web logs
    nginx-logs [n]           tail nginx logs
    image-logs [n]           tail image worker logs
    all-logs [n]             tail all services
    log-problems [hours]     each kind of warning and error the web, worker and
                             image services logged, once, with its count and
                             first and last time (default 24 hours)
                             Each of these reads the containers on the host now
                             and exits 3 when a container is gone or no line
                             came back; scripts/search-logs.sh on the
                             workstation reads the lines shipped off the host

  Host
    mem                      free -h
    memory-detail [--check]  where the RAM goes: meminfo, swap priorities,
                             compressed in-RAM swap, top processes, containers;
                             --check fails unless a fifth of memory is available
                             and nothing swapped
    memory-watch [seconds]   sample available memory across an upload and report
                             the minimum reached (default 300s)
    disk                     df -h, DB file sizes, docker and journal usage, set-aside DB copies
    systemd                  footbag.service status and journal; backup timer,
                             service and journal; burst monitor timer,
                             service and journal; the database directory's
                             erasure-replay and declared-restore markers
    host-access              effective sshd settings, the provider default
                             account and agent, and every account that can log
                             in with its key fingerprints
    dnf-history              where the Amazon Linux release came from: the
                             release file, dnf's release variables, every dnf
                             transaction and those that changed system-release

  Workers
    worker-status            worker container status + restart history
    image-status             image worker container status + /health probe

  Background jobs
    job-runs [job-name]      latest 10 system_job_runs (optionally filtered)
    job-runs <job-name> --within-hours <n>
                             exit 3 unless a run of the job started within n
                             hours and succeeded
    job-runs <job-name> --since <UTC time>
                             the same, for a run started at or after the time
    reconciliation-issues --since <UTC time>
                             exit 3 if reconciliation raised an issue since the
                             time, or any is outstanding
    payment-flows <flow> --since <UTC time>
                             what one Stripe flow left in the payment tables
                             (every flow test-mode but live-canary, the one
                             real-money donation); exit 3 unless every claim
                             holds
    ap-expiry-health         single-purpose health gate for AP expiry worker
    stale-runs               'running' rows older than 1h (likely stale)
    media-jobs               latest 50 failed or stuck video jobs, with times
                             and the stored error; a photo has no job
    ap-reminders [member]    active_player_reminder_sent rows
    work-queue [task-type]   work_queue_items (optionally filtered)

  AWS
    aws-whoami               aws sts get-caller-identity (inside web)
    ses-identity             SES identity verification state
    ses-quota                SES send quota
    ses-suppression <email>  SES suppression check
    ses-bounces [--since t]  bounce/complaint feed rows; with --since, exit 3
                             unless a bounce was processed after UTC time t
    active-alarms            alarms /admin/alarms lists as active; exit 3 if any
    alarm-events --since t [--alarm name]
                             alarms the site recorded raised and cleared
                             since UTC time t; exit 3 if none was both
    kms-probe               minimal KMS Sign call against JWT_KMS_KEY_ID
    jwt-kid                  show JWT_KMS_KEY_ID from env file

  Data integrity
    orphans                  FKs pointing at nonexistent rows
    stubs                    stub historical_persons rows
    unverified-members [d]   members unverified > d days (default 1)
    merge-drift              members vs HP field drift
    slug-collisions          case-insensitive slug dupes
    email-dupes              login_email_normalized dupes

  Identity & claims
    legacy-claims [n]        recent claim merges (last n audit_entries)
    tier-mapping             the tier each unclaimed old account would get if
                             claimed today, counts only; exit 3 if none loaded
    import-counts            loaded old accounts by source, id and column
                             digests, and the schema baseline row; no values
    claim-conversion --since <UTC time>
                             members since then who reached the claim step,
                             claimed, or went on without linking; counts only
    account-tokens [member]  account_tokens with state (active/used/expired)
    tier-status <member>     effective tier predicates incl. admin short-circuit
    rate-limit-status        notes on in-memory rate-limit state (no inspection)

  Audit
    admin-audit [n]          last n admin audit_entries

  Performance
    db-sizes                 per-table row counts
    table-digests            row count + content hash per table group
    table-digests --records-before <UTC time>
                             the same, with payments, the audit rows up to the
                             time, and any one-off migration in the ledger
    wal-size                WAL/SHM sizes (host + container)
    split-wal-check          compare host vs web vs worker DB views

  Production readiness
    tls-cert                 TLS cert expiry for PUBLIC_BASE_URL
    origin-probe             curl PUBLIC_BASE_URL/health/ready
    origin-fence             nginx closes a request without the origin header
    nginx-test               nginx -t inside nginx container
    dns-check                dig A/AAAA for PUBLIC_BASE_URL host; fails when no
                             A record reaches an address

  Rollback visibility
    deploy-history [n]       last n starts, stops and failures of the site
                             service (default 20)
    previous-release         live install, deploy record, upload dirs

  State-change (confirm-required)
    force-tick -y            force immediate outbox drain (staging only)

  help                       this message
HELP
}

# ---------------- Dispatcher ----------------

# The host confirms its own environment before anything reports on it: a host
# recording no deployed environment is not one these diagnostics describe.
require_deployed_host() {
  local recorded out
  if ! out="$(sudo awk -F= '$1=="FOOTBAG_ENV"{sub(/^[^=]*=/,""); print}' "$ENV_FILE" 2>&1)"; then
    crr_error "REFUSING: ${ENV_FILE} could not be read (${out##*$'\n'}), so this host cannot confirm its environment. Nothing was run."
    exit 1
  fi
  recorded="${out##*$'\n'}"
  if [[ -z "$recorded" ]]; then
    crr_error "REFUSING: ${ENV_FILE} records no FOOTBAG_ENV, so this host cannot confirm its environment. Nothing was run."
    exit 1
  fi
  if [[ "$recorded" != "staging" && "$recorded" != "production" ]]; then
    crr_error "REFUSING: ${ENV_FILE} records FOOTBAG_ENV='${recorded}', not staging or production. Nothing was run."
    exit 1
  fi
  HOST_ENV="$recorded"
}

# The environment the host recorded, set only once require_deployed_host has
# confirmed it; empty means unconfirmed.
HOST_ENV=""

main() {
  local sub="${1:-help}"
  if (( $# > 0 )); then shift; fi
  case "$sub" in
    help|-h|--help) ;;
    *) require_deployed_host ;;
  esac
  case "$sub" in
    status)               cmd_status ;;
    containers)           cmd_containers ;;
    health)               cmd_health ;;
    time)                 cmd_time ;;
    clock)                cmd_clock ;;
    journal)              cmd_journal "${1:-}" "${2:-100}" ;;
    oom-kills)            cmd_oom_kills "${1:-20}" ;;
    git-sha)              cmd_git_sha ;;

    db-counts)            cmd_db_counts ;;
    outbox)               cmd_outbox "${1:-}" ;;
    outbox-pending)       cmd_outbox_pending ;;
    outbox-retrying)      cmd_outbox_retrying ;;
    dead-letter)          cmd_dead_letter ;;
    member)               cmd_member "${1:?usage: member <email|slug>}" ;;
    config)               cmd_config "${1:-}" ;;
    integrity)            cmd_integrity ;;

    worker-logs)          cmd_worker_logs "${1:-80}" ;;
    web-logs)             cmd_web_logs "${1:-80}" ;;
    nginx-logs)           cmd_nginx_logs "${1:-80}" ;;
    image-logs)           cmd_image_logs "${1:-80}" ;;
    all-logs)             cmd_all_logs "${1:-80}" ;;
    log-problems)         cmd_log_problems "${1:-24}" ;;

    mem)                  cmd_mem ;;
    memory-detail)        cmd_memory_detail "$@" ;;
    memory-watch)         cmd_memory_watch "${1:-300}" ;;
    disk)                 cmd_disk ;;
    systemd)              cmd_systemd ;;
    host-access)          cmd_host_access ;;
    dnf-history)          cmd_dnf_history ;;

    aws-whoami)           cmd_aws_whoami ;;
    ses-identity)         cmd_ses_identity ;;
    ses-quota)            cmd_ses_quota ;;
    ses-suppression)      cmd_ses_suppression "${1:?usage: ses-suppression <email>}" ;;
    ses-bounces)          cmd_ses_bounces "$@" ;;
    active-alarms)        cmd_active_alarms ;;
    alarm-events)         cmd_alarm_events "$@" ;;
    kms-probe)           cmd_kms_probe ;;
    jwt-kid)              cmd_jwt_kid ;;

    orphans)              cmd_orphans ;;
    stubs)                cmd_stubs ;;
    unverified-members)   cmd_unverified_members "${1:-1}" ;;
    merge-drift)          cmd_merge_drift ;;
    slug-collisions)      cmd_slug_collisions ;;
    email-dupes)          cmd_email_dupes ;;

    admin-audit)          cmd_admin_audit "${1:-20}" ;;
    job-runs)             cmd_job_runs "$@" ;;
    onboarding)           cmd_onboarding "$@" ;;
    login-capable)        cmd_login_capable "$@" ;;
    admin-login-hash)     cmd_admin_login_hash "$@" ;;
    topic-routes)         cmd_topic_routes "$@" ;;
    curation-walk)        cmd_curation_walk "$@" ;;
    claimable-player)     cmd_claimable_player "$@" ;;
    reconciliation-issues) cmd_reconciliation_issues "$@" ;;
    payment-flows)        cmd_payment_flows "$@" ;;
    ap-expiry-health)     cmd_ap_expiry_health ;;
    legacy-claims)        cmd_legacy_claims "${1:-20}" ;;
    tier-mapping)         cmd_tier_mapping "$@" ;;
    import-counts)        cmd_import_counts "$@" ;;
    claim-conversion)     cmd_claim_conversion "$@" ;;
    account-tokens)       cmd_account_tokens "${1:-}" ;;
    work-queue)           cmd_work_queue "${1:-}" ;;
    tier-status)          cmd_tier_status "${1:?usage: tier-status <member-id-or-slug>}" ;;
    ap-reminders)         cmd_ap_reminders "${1:-}" ;;
    stale-runs)           cmd_stale_runs ;;
    media-jobs)           cmd_media_jobs ;;
    rate-limit-status)    cmd_rate_limit_status ;;
    worker-status)        cmd_worker_status ;;
    image-status)         cmd_image_status ;;


    db-sizes)             cmd_db_sizes ;;
    table-digests)        cmd_table_digests "$@" ;;
    wal-size)             cmd_wal_size ;;
    split-wal-check)      cmd_split_wal_check ;;

    tls-cert)             cmd_tls_cert ;;
    origin-probe)         cmd_origin_probe ;;
    origin-fence)         cmd_origin_fence ;;
    nginx-test)           cmd_nginx_test ;;
    dns-check)            cmd_dns_check ;;

    deploy-history)       cmd_deploy_history "${1:-20}" ;;
    previous-release)     cmd_previous_release ;;

    force-tick)           cmd_force_tick "${1:-}" ;;

    help|-h|--help)       cmd_help ;;
    *) echo "unknown subcommand: $sub"; cmd_help; exit 2 ;;
  esac
}

# One line: under `bash -s` a command reading stdin (compose exec -T) could
# otherwise consume a later line of the stream before bash reads it.
main "$@"; crr_finish
