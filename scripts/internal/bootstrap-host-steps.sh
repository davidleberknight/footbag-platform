# shellcheck shell=bash
#
# The host bootstrap's steps, what proves each one done, and the command that
# finishes it. Sourced by scripts/bootstrap-host.sh, which runs the steps, and by
# scripts/bringup-status.sh, which reports them, so the two cannot disagree about
# what "done" means: a step the dashboard calls done is a step the bootstrap
# skips, and a step it calls pending names the command the bootstrap would run.
#
# Every verdict reads an outcome, never a marker a step left behind: the
# daemon's effective configuration, the package manager's record, the host
# resolving its own credential chain, the containers' own health checks, the
# Terraform plans, the pin file verified against the Lightsail API. The probes
# below gather those facts into the caller's associative array P; the verdict
# function judges one step from P and from nothing else, so a test can hand it a
# finished host and take one fact away at a time.
#
# The caller declares `declare -A P`, sets BH_TARGET, and has sourced
# scripts/lib/host-env-remote.sh (for the wire and the announced ssh seam).

BH_STEPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BH_REPO_ROOT="$(cd "${BH_STEPS_DIR}/../.." && pwd)"
BH_STATUS_HALF="${BH_STEPS_DIR}/bootstrap-host-status-remote.sh"
BH_DNF_PARSER="${BH_STEPS_DIR}/dnf-check-update-remote.sh"
# Sent ahead of the status half, which cannot source it.
BH_REPORT_LIB="${BH_REPO_ROOT}/scripts/lib/closing-report-remote.sh"
# The backup probe reads the bucket's name from Terraform, and the bucket's
# newest backup through the shared snapshot library, which the replacement in
# scripts/bootstrap-host.sh uses too, so the two read one backup the same way.
# shellcheck source=../lib/terraform-output.sh
declare -F tf_output_read >/dev/null || source "${BH_REPO_ROOT}/scripts/lib/terraform-output.sh"
# shellcheck source=../lib/host-snapshot.sh
source "${BH_STEPS_DIR}/../lib/host-snapshot.sh"

# The containers the deployed runtime consists of. A deploy that brought up some
# of them is not a deployed runtime: a missing worker sends no mail, a missing
# image service serves no media, and either looks healthy from the front page.
BH_CONTAINERS=(web worker image nginx)
# The ones that ship their output to CloudWatch Logs. The image service logs
# locally by design.
BH_LOGGING_CONTAINERS=(web worker nginx)
# The account the containers run as, which owns the database directory.
BH_APP_UID=1000

# The steps, in the order the bootstrap runs them.
BH_STEPS=(terraform pin account packages layout envrecord dbdir credentials cwagent deploy origintls backup feeds sshd swap operatorkeys snapshot)

# Test seams (CI only; operators never set these). Each replaces one external
# binary or the directory sibling scripts are found in, and each is announced,
# because a run through a stand-in proves nothing about the estate.
BH_TF_BIN="${BOOTSTRAP_HOST_TF_BIN:-terraform}"
BH_AWS_BIN="${BOOTSTRAP_HOST_AWS_BIN:-aws}"
BH_SCRIPTS="${BOOTSTRAP_HOST_SCRIPTS_DIR:-${BH_REPO_ROOT}/scripts}"
BH_DEPLOY="${BOOTSTRAP_HOST_SCRIPTS_DIR:+${BOOTSTRAP_HOST_SCRIPTS_DIR}/deploy_to_aws.sh}"
BH_DEPLOY="${BH_DEPLOY:-${BH_REPO_ROOT}/deploy_to_aws.sh}"
BH_DEPLOY_CODE="${BH_SCRIPTS}/deploy-code.sh"
BH_SCHEMA_REPO="${BOOTSTRAP_HOST_SCHEMA_REPO:-${BH_REPO_ROOT}}"
bh_announce_seams() {
  [[ -n "${BOOTSTRAP_HOST_SCHEMA_REPO:-}" ]] && echo "SYNTHETIC: the schema file from '${BH_SCHEMA_REPO}' -- this run proves nothing about the estate." >&2
  [[ -n "${BOOTSTRAP_HOST_TF_BIN:-}" ]] && echo "SYNTHETIC: terraform='${BH_TF_BIN}' -- this run proves nothing about the estate." >&2
  [[ -n "${BOOTSTRAP_HOST_AWS_BIN:-}" ]] && echo "SYNTHETIC: aws='${BH_AWS_BIN}' -- this run proves nothing about the estate." >&2
  [[ -n "${BOOTSTRAP_HOST_SCRIPTS_DIR:-}" ]] && echo "SYNTHETIC: sibling scripts from '${BH_SCRIPTS}' -- this run proves nothing about the estate." >&2
  return 0
}

# ── Probes ───────────────────────────────────────────────────────────────────

# bh_parse_status <stream>
# Reads the status half's KEY=VALUE lines into P. Returns 1 when the stream
# carries no status section, which is a host that did not answer.
bh_parse_status() {
  local stream="$1" line in=0
  grep -q '^---FOOTBAG-BOOTSTRAP-STATUS---$' <<< "$stream" || return 1
  while IFS= read -r line; do
    if [[ "$line" == "---FOOTBAG-BOOTSTRAP-STATUS---" ]]; then in=1; continue; fi
    [[ "$line" == "---FOOTBAG-END---" ]] && break
    (( in )) || continue
    [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] && P["${BASH_REMATCH[1]}"]="${BASH_REMATCH[2]}"
  done <<< "$stream"
  return 0
}

# bh_probe_host <alias>
# Two sessions as the alias's account, through the wire. The first logs in and
# runs nothing privileged; the second runs the status body under sudo. Answering
# the second proves a key login on the alias's port and sudo accepting the
# password, which is the shared account's whole outcome; the body then reports
# everything else.
#
# The first exists because a host that does not answer the second can be in
# three states that call for opposite actions, and folding them together is what
# once sent a re-run down the first-login path on a working host:
#   unreachable     nothing answered on the alias's port. On a fresh instance
#                   that is expected while it boots.
#   login-refused   the host answered and refused footbag's key: no account yet,
#                   or an account without the key.
#   sudo-refused    footbag logged in, and sudo refused the password. That is an
#                   account that exists and is in use, so it is reported and
#                   never repaired: the first-login path would reset a password
#                   other people hold.
# P[HOST_PROBE] carries the state and P[HOST_PROBE_SAID] the client's own last
# line, so the operator reads what ssh said rather than a guess at it.
BH_LOGIN_SENTINEL="---FOOTBAG-LOGIN-OK---"

# bh_report_probe_problems <alias> <stderr-file>
# Lists the status half's marked problems in the caller's closing report, each
# once however many times the host is probed in one run, since a run re-reads the
# host after every step. A caller not on scripts/lib/closing-report.sh gets them
# on its standard error instead.
BH_PROBE_SEEN=""
bh_report_probe_problems() {
  local alias="$1" err="$2" line fresh
  [[ -s "$err" ]] || return 0
  fresh="${err}.fresh"
  : > "$fresh"
  while IFS= read -r line; do
    [[ "$line" == ---FOOTBAG-PROBLEM---\ * ]] || continue
    grep -qxF -- "$line" <<< "$BH_PROBE_SEEN" && continue
    BH_PROBE_SEEN+="${line}"$'\n'
    printf '%s\n' "$line" >> "$fresh"
  done < "$err"
  if declare -F cr_harvest >/dev/null; then
    cr_harvest --sentinels-only "status of ${alias}" "$fresh"
  fi
  cat "$fresh" >&2
  rm -f "$fresh"
}

bh_probe_host() {
  local alias="$1" stream="" login="" rc=0
  P[HOST_REACHED]=no
  P[HOST_PROBE]=unknown
  P[HOST_PROBE_SAID]=""
  require_host_ssh_opts || { P[HOST_REACHED]=unknown; return 0; }
  login="$("$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$alias" "echo ${BH_LOGIN_SENTINEL}" </dev/null 2>&1)" || rc=$?
  if ! grep -qxF -- "$BH_LOGIN_SENTINEL" <<< "$login"; then
    P[HOST_PROBE_SAID]="$(grep -v '^[[:space:]]*$' <<< "$login" | tail -1 || true)"
    # OpenSSH's client reports an authentication failure as
    # "<user>@<host>: Permission denied (<methods>)." and exits 255; any other
    # failure to get a shell (refused, timed out, no route) is the host not
    # answering at all.
    if (( rc == 255 )) && grep -q 'Permission denied' <<< "$login"; then
      P[HOST_PROBE]=login-refused
    else
      P[HOST_PROBE]=unreachable
    fi
    return 0
  fi
  # The facts come from standard output only; the half's marked problems come on
  # standard error, so none can be read as a fact.
  local err
  if declare -F _cr_tmp >/dev/null; then
    err="$(mktemp "$(_cr_tmp)/probe.XXXXXX")"
  else
    err="$(mktemp)"
  fi
  # The verdict on the session is read from the stream, below: a host that did
  # not answer carries no status section. A failed session keeps the client's
  # or sudo's last word.
  stream="$(
    {
      printf '%s\n' "$SUDO_PASS"
      # The pinned release, so the probe can read whether anything is left to
      # install at it; the dnf listing parser reads that answer.
      printf 'PIN_AMAZON_LINUX_RELEASE=%q\n' "${P[PIN_AMAZON_LINUX_RELEASE]:-}"
      cat "$BH_REPORT_LIB"
      cat "$BH_DNF_PARSER"
      cat "$BH_STATUS_HALF"
    } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash -s footbag-bootstrap-status' 2>"$err"
  )" || P[HOST_PROBE_SAID]="$(grep -v -e '^---FOOTBAG-PROBLEM--- ' -e '^[[:space:]]*$' -- "$err" | tail -n 1 || [[ $? == 1 ]])"
  bh_report_probe_problems "$alias" "$err"
  rm -f "$err"
  if bh_parse_status "$stream"; then
    P[HOST_REACHED]=yes
    P[HOST_PROBE]=ok
  else
    P[HOST_PROBE]=sudo-refused
  fi
  return 0
}

# bh_probe_host_env <target>
# The host env verifier, which holds every value on the host against what
# Terraform publishes and the committed host config. Run only on a host that
# answered, with the one password line; P[HOST_ENV_VERIFY] stays unset otherwise,
# and the row says the verifier was not run rather than calling the record done.
bh_probe_host_env() {
  local rc=0 out
  [[ "${P[HOST_REACHED]:-}" == "yes" ]] || return 0
  bh_probe_report
  # Production's password was typed once for the whole run, so the verifier is
  # handed it on, marked, rather than asking at the terminal again.
  if [[ "$1" == "production" ]]; then
    out="$(printf '%s\n' "$SUDO_PASS" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 FOOTBAG_CR_REPORT_TO="$BH_PROBE_REPORT" bash "${BH_SCRIPTS}/verify-host-env.sh" --target "$1" 2>&1)" || rc=$?
  else
    out="$(printf '%s\n' "$SUDO_PASS" | FOOTBAG_CR_REPORT_TO="$BH_PROBE_REPORT" bash "${BH_SCRIPTS}/verify-host-env.sh" --target "$1" 2>&1)" || rc=$?
  fi
  P[HOST_ENV_VERIFY_SAID]=""
  if (( rc == 0 )); then
    P[HOST_ENV_VERIFY]=ok
  else
    P[HOST_ENV_VERIFY]=fail
    P[HOST_ENV_VERIFY_SAID]="$(bh_reason "$out" "$BH_PROBE_REPORT")"
  fi
  bh_probe_report_done
  return 0
}

# bh_reason <output>
# What a check printed about why it failed, on one line: its FAIL lines, or its
# last non-blank line when it prints none. A probe keeps this rather than only
# the exit status, so a row reads the reason and not merely that one exists.
#
# A check on the closing-report library lists its own problems in the report of
# whatever run started it. A probe's check decides a step's state and is not a
# problem of this run, and bootstrap-host probes again after every step, so a
# check that failed before its step fixed it would fail the whole run. Each probe
# therefore points the check's report at a private file (bh_probe_report), and
# the errors in it serve as the reason when the check printed no FAIL line.
bh_probe_report() {
  BH_PROBE_REPORT="$(mktemp)"
}

bh_probe_report_done() {
  rm -f "$BH_PROBE_REPORT"
  BH_PROBE_REPORT=""
}

bh_reason() {
  local out="$1" report="${2:-}" said
  said="$(grep -E '^[[:space:]]*FAIL[[:space:]]' <<< "$out" \
    | sed -E 's/^[[:space:]]*FAIL[[:space:]]+//; s/[[:space:]]+/ /g; s/ $//' | paste -sd ';' - | sed 's/;/; /g' || true)"
  if [[ -z "$said" && -n "$report" && -s "$report" ]]; then
    said="$(grep -E $'^ERROR\t' "$report" | cut -f2- | paste -sd ';' - | sed 's/;/; /g' || true)"
  fi
  if [[ -z "$said" ]]; then
    said="$(grep -v '^[[:space:]]*$' <<< "$out" | tail -1 | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//' || true)"
  fi
  printf '%s' "${said:0:400}"
}

# bh_unread <output> <report-file>
# The line in which a failed check says a read did not answer (AWS or Terraform
# refused it, or the identity did not authenticate), or nothing. A check that
# never got its answer has found nothing wrong, so its step is unread, not
# unfinished. A failure that names no such read stays a failure.
bh_unread() {
  local lines
  lines="$(grep -E $'^ERROR\t' "$2" | cut -f2- || true)"$'\n'"$1"
  lines="$(grep -E 'could not (be )?(read|settled)|did not authenticate' <<< "$lines" \
    | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//' || true)"
  lines="${lines%%$'\n'*}"
  printf '%s' "${lines:0:400}"
}

# The oldest a healthy host's newest backup can be, in seconds: the fifteen
# minutes past which the backup-age alarm fires, so this never calls stale what
# the alarm calls healthy.
BH_BACKUP_LIMIT=900

# bh_probe_pin <target>
bh_probe_pin() {
  local rc=0 out
  bh_probe_report
  out="$(FOOTBAG_CR_REPORT_TO="$BH_PROBE_REPORT" bash "${BH_SCRIPTS}/install-known-hosts.sh" --target "$1" --check </dev/null 2>&1)" || rc=$?
  case "$rc" in
    0) P[PIN]=current ;;
    1) P[PIN]=stale ;;
    *) P[PIN]=unknown ;;
  esac
  P[PIN_SAID]=""
  (( rc == 0 )) || P[PIN_SAID]="$(bh_reason "$out" "$BH_PROBE_REPORT")"
  bh_probe_report_done
}

# bh_probe_terraform <target>
# The three trees an environment stands on, planned for drift.
bh_probe_terraform() {
  local target="$1" tree key rc
  for tree in "$target" shared identity; do
    key=TF_PLAN
    [[ "$tree" == shared ]] && key=TF_PLAN_SHARED
    [[ "$tree" == identity ]] && key=TF_PLAN_IDENTITY
    rc=0
    local out
    out="$("$BH_TF_BIN" -chdir="${BH_REPO_ROOT}/terraform/${tree}" plan -detailed-exitcode -input=false -lock=false \
      -no-color </dev/null 2>&1)" || rc=$?
    P[${key}_SAID]=""
    case "$rc" in
      0) P[$key]=insync ;;
      2) P[$key]=drift ;;
      *) P[$key]=unknown; P[${key}_SAID]="$(bh_reason "$out")" ;;
    esac
  done
  local state
  state="$("$BH_TF_BIN" -chdir="${BH_REPO_ROOT}/terraform/${target}" state list </dev/null 2>/dev/null || true)"
  if [[ -n "$state" ]]; then
    grep -q 'aws_sns_topic_subscription\.ses_feedback_feed' <<< "$state" \
      && P[TF_SES_SUBSCRIPTION]=present || P[TF_SES_SUBSCRIPTION]=absent
  fi
}

# bh_probe_aws <target>
# The identities a rebuilt host takes over, which keys each holds, whether the
# agent's metrics arrive where the alarms read them, the automatic snapshot,
# the feeds flag the values file declares, and on production the go-live
# marker. Each reads unknown rather than failing when it cannot be read. The
# snapshot and the agent metrics read fail only when their verifier found a
# fault, or failed without saying that a read did not answer.
bh_probe_aws() {
  local target="$1" ids rc
  ids="$("$BH_AWS_BIN" iam list-access-keys --user-name "footbag-${target}-source-profile" \
    --query 'AccessKeyMetadata[].AccessKeyId' --output text </dev/null 2>/dev/null)" \
    && P[IAM_SRC_KEYS]="$(tr -s '[:space:]' ' ' <<< "$ids" | sed 's/^ //; s/ $//; s/None//')" \
    || P[IAM_SRC_KEYS]=unknown
  ids="$("$BH_AWS_BIN" iam list-access-keys --user-name "footbag-${target}-cwagent-publisher" \
    --query 'AccessKeyMetadata[].AccessKeyId' --output text </dev/null 2>/dev/null)" \
    && P[IAM_CW_KEYS]="$(tr -s '[:space:]' ' ' <<< "$ids" | sed 's/^ //; s/ $//; s/None//')" \
    || P[IAM_CW_KEYS]=unknown
  # The inactive ones apart, because what the maintainer may do with a key
  # depends on it: an active key the host does not hold is retired, and only one
  # already inactive when it is read is ever deleted.
  ids="$("$BH_AWS_BIN" iam list-access-keys --user-name "footbag-${target}-source-profile" \
    --query 'AccessKeyMetadata[?Status==`Inactive`].AccessKeyId' --output text </dev/null 2>/dev/null)" \
    && P[IAM_SRC_INACTIVE]="$(tr -s '[:space:]' ' ' <<< "$ids" | sed 's/^ //; s/ $//; s/None//')" \
    || P[IAM_SRC_INACTIVE]=unknown
  ids="$("$BH_AWS_BIN" iam list-access-keys --user-name "footbag-${target}-cwagent-publisher" \
    --query 'AccessKeyMetadata[?Status==`Inactive`].AccessKeyId' --output text </dev/null 2>/dev/null)" \
    && P[IAM_CW_INACTIVE]="$(tr -s '[:space:]' ' ' <<< "$ids" | sed 's/^ //; s/ $//; s/None//')" \
    || P[IAM_CW_INACTIVE]=unknown

  # The newest backup object, which is what the timer exists to produce: a timer
  # active and enabled whose runs all fail reads done on its own state alone.
  P[BACKUP_AGE]=unknown
  if tf_output_read "${BH_REPO_ROOT}/terraform/${target}" snapshots_bucket_name 2>/dev/null \
       && [[ -n "$TF_OUTPUT_VALUE" ]] && host_newest_backup "$BH_AWS_BIN" "$TF_OUTPUT_VALUE"; then
    if [[ -z "$HS_NEWEST_BACKUP" ]]; then
      P[BACKUP_AGE]=none
    else
      local newest_epoch
      newest_epoch="$(date -u -d "$HS_NEWEST_BACKUP" +%s 2>/dev/null)" \
        && P[BACKUP_AGE]=$(( $(date -u +%s) - newest_epoch ))
    fi
  fi

  bh_probe_cw_metrics "$target"

  local out
  rc=0
  bh_probe_report
  out="$(FOOTBAG_CR_REPORT_TO="$BH_PROBE_REPORT" bash "${BH_SCRIPTS}/verify-host-snapshots.sh" --target "$target" </dev/null 2>&1)" || rc=$?
  P[SNAPSHOT_SAID]=""
  P[SNAPSHOT_DUE]=""
  P[SNAPSHOT_INSTANCE]=""
  # Exit 3 is the verifier's not-yet-due: a new instance whose add-on is
  # Enabled. It counts only with the line naming the instance and the time the
  # first snapshot is due by; without that line it is a failure like any other.
  local due_re='^== first automatic snapshot of ([^ ]+) is due by ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}Z)'
  local due_line
  due_line="$(grep -E "$due_re" <<< "$out" | tail -n 1 || [[ $? == 1 ]])"
  if (( rc == 0 )); then
    P[SNAPSHOT]=ok
  elif (( rc == 3 )) && [[ "$due_line" =~ $due_re ]]; then
    P[SNAPSHOT]=due; P[SNAPSHOT_INSTANCE]="${BASH_REMATCH[1]}"; P[SNAPSHOT_DUE]="${BASH_REMATCH[2]}"
  else
    P[SNAPSHOT]=unknown; P[SNAPSHOT_SAID]="$(bh_unread "$out" "$BH_PROBE_REPORT")"
    # An instance listed with no snapshot is a finding, whatever else went unread.
    if [[ -z "${P[SNAPSHOT_SAID]}" ]] || grep -qE 'has no (successful )?automatic snapshot' <<< "$out"; then
      P[SNAPSHOT]=fail; P[SNAPSHOT_SAID]="$(bh_reason "$out" "$BH_PROBE_REPORT")"
    fi
  fi
  bh_probe_report_done

  P[FEEDS_FLAG]="$(bh_tfvars_flag "$target" enable_feed_queues)"

  if [[ "$target" == "production" ]]; then
    local marker
    marker="$("$BH_AWS_BIN" ssm get-parameter --name /footbag/production/app/production_live \
      --region us-east-1 --query Parameter.Value --output text </dev/null 2>/dev/null || true)"
    case "$marker" in
      true|false) P[MARKER]="$marker" ;;
      *) P[MARKER]=unknown ;;
    esac
    # The origin certificate's copy, by its fingerprint, a plain parameter, so
    # no secret is read. Parameter Store's own not-found is the copy not created
    # yet (the origin record is off); any other failure is unread, with its
    # reason, never absent.
    local copied
    if copied="$("$BH_AWS_BIN" ssm get-parameter --name /footbag-host/production/origin-tls/fingerprint \
        --region us-east-1 --query Parameter.Value --output text </dev/null 2>&1)"; then
      P[ORIGIN_COPY]="$copied"
    elif [[ "$copied" == *ParameterNotFound* ]]; then
      P[ORIGIN_COPY]=absent
    else
      P[ORIGIN_COPY]=unknown
      P[ORIGIN_COPY_SAID]="${copied##*$'\n'}"
    fi
  fi
}

# bh_probe_cw_metrics <target> [since]
# Whether the agent's metrics arrive where the alarms read them, from the
# verifier that asserts the binding and the liveness together. Read alone as
# well as with the rest, because a run that just installed the agent polls it
# while the metrics are on their way. With <since>, a UTC time, only a datapoint
# from then on counts: the agent publishes no instance dimension, so the
# datapoints the host it replaced published in the last minutes would
# otherwise pass for the new agent's. Each read is bounded, so a client that
# hangs reads as an unread check rather than holding the run.
BH_METRICS_PROBE_SECS=180
bh_probe_cw_metrics() {
  local out rc=0 since=()
  [[ -n "${2:-}" ]] && since=(--since "$2")
  bh_probe_report
  out="$(FOOTBAG_CR_REPORT_TO="$BH_PROBE_REPORT" timeout "$BH_METRICS_PROBE_SECS" \
    bash "${BH_SCRIPTS}/verify-cwagent-metrics.sh" --target "$1" ${since[@]+"${since[@]}"} </dev/null 2>&1)" || rc=$?
  P[CW_METRICS_SAID]=""
  if (( rc == 0 )); then
    P[CW_METRICS]=ok
  else
    P[CW_METRICS]=unknown; P[CW_METRICS_SAID]="$(bh_unread "$out" "$BH_PROBE_REPORT")"
    # The status `timeout` ends a client that hangs with.
    (( rc != 124 )) || P[CW_METRICS_SAID]="no answer within ${BH_METRICS_PROBE_SECS}s"
    # A metric read to have no datapoint is a finding, whatever else went unread.
    if [[ -z "${P[CW_METRICS_SAID]}" ]] || grep -q 'no datapoints' <<< "$out"; then
      P[CW_METRICS]=fail; P[CW_METRICS_SAID]="$(bh_reason "$out" "$BH_PROBE_REPORT")"
    fi
  fi
  bh_probe_report_done
}

# bh_tfvars_flag <target> <name>
# Prints true or false as the environment's values file declares the flag, false
# when it does not mention it (every gate defaults off), unknown when the file
# cannot be read.
bh_tfvars_flag() {
  local file="${BOOTSTRAP_HOST_TFVARS:-${BH_REPO_ROOT}/terraform/$1/terraform.tfvars}" value
  [[ -r "$file" ]] || { echo unknown; return 0; }
  value="$(grep -E "^[[:space:]]*$2[[:space:]]*=" "$file" | tail -1 | sed -E 's/.*=[[:space:]]*([a-z]+).*/\1/' || true)"
  case "$value" in
    true) echo true ;;
    *) echo false ;;
  esac
}

# bh_manifest_pins
# The versions the tool-version list pins, which the packages and agent steps
# are judged against.
bh_manifest_pins() {
  tool_pin COMPOSE_VERSION 2>/dev/null && P[PIN_COMPOSE_VERSION]="$TOOL_PIN_VALUE"
  tool_pin CWAGENT_VERSION 2>/dev/null && P[PIN_CWAGENT_VERSION]="$TOOL_PIN_VALUE"
  tool_pin SQLITE_VERSION 2>/dev/null && P[PIN_SQLITE_VERSION]="$TOOL_PIN_VALUE"
  tool_pin DOCKER_ENGINE_HOST 2>/dev/null && P[PIN_DOCKER_ENGINE_HOST]="$TOOL_PIN_VALUE"
  tool_pin AMAZON_LINUX_RELEASE 2>/dev/null && P[PIN_AMAZON_LINUX_RELEASE]="$TOOL_PIN_VALUE"
  return 0
}

# ── Verdicts ─────────────────────────────────────────────────────────────────

BH_STATE=""
BH_TITLE=""
BH_DETAIL=""
BH_NEXT=""

bh_has_word() { [[ " $1 " == *" $2 "* ]]; }
bh_sorted_words() { tr -s '[:space:]' '\n' <<< "$1" | grep -v '^$' | sort -u | tr '\n' ' ' || true; }

# bh_container_health <name>
# Prints the status the named service's container reports, or "absent".
bh_container_health() {
  local svc="$1" entry
  local IFS=','
  for entry in ${P[CONTAINERS]:-}; do
    entry="${entry# }"
    local name="${entry%% *}" status="${entry#* }"
    if [[ "$name" =~ (^|[-_])${svc}([-_][0-9]+)?$ ]]; then
      printf '%s' "$status"
      return 0
    fi
  done
  printf 'absent'
}

# bh_extra_keys <iam-key-list> <host-key-id>
# The user's keys other than the one the host holds.
bh_extra_keys() {
  local k out=""
  for k in $1; do
    [[ "$k" == "$2" ]] || out+="${k} "
  done
  printf '%s' "${out% }"
}

# bh_keys_in <key-list> <subset-list>
# The keys of the first list that are also in the second.
bh_keys_in() {
  local k out=""
  for k in $1; do
    bh_has_word "$2" "$k" && out+="${k} "
  done
  printf '%s' "${out% }"
}

# bh_cwagent_key_in_service
# True when the agent on the host holds one of the publisher's active keys, so
# an upgrade can keep it rather than mint another. A key the user holds
# inactive cannot publish, and an unread inactive list proves nothing either way.
bh_cwagent_key_in_service() {
  [[ -n "${P[CWAGENT_KEY_ID]:-}" && "${P[IAM_CW_KEYS]-unknown}" != "unknown" \
      && "${P[IAM_CW_INACTIVE]-unknown}" != "unknown" ]] \
    && bh_has_word "${P[IAM_CW_KEYS]}" "${P[CWAGENT_KEY_ID]}" \
    && ! bh_has_word "${P[IAM_CW_INACTIVE]}" "${P[CWAGENT_KEY_ID]}"
}

# bh_extra_keys_verdict <keys> <inactive> <host-key> <done-detail> <subject> <retire-cmd> <delete-cmd>
# A user also holding keys its host does not use. Whether such a key is retired
# or deleted is the maintainer's decision, never a script's, so the step reads
# INFO rather than pending: the host works, and the row names the installer's
# --retire for an active key and --delete for one already inactive. A key is
# deleted only once it has been seen inactive, so whatever still held it has had
# the time between to fail visibly.
bh_extra_keys_verdict() {
  local keys="$1" inactive="$2" host_key="$3" done_detail="$4" subject="$5" retire="$6" delete="$7"
  local extra active dead k
  extra="$(bh_extra_keys "$keys" "$host_key")"
  if [[ -z "$extra" ]]; then
    BH_STATE=DONE; BH_DETAIL="$done_detail"
    return 0
  fi
  dead="$(bh_keys_in "$extra" "$inactive")"
  active=""
  for k in $extra; do bh_has_word "$dead" "$k" || active+="${k} "; done
  active="${active% }"
  BH_STATE=INFO
  if [[ -n "$active" ]]; then
    BH_DETAIL="${subject} also holds ${active}, active, which the host does not use; retiring it is the maintainer's call"
    BH_NEXT="${retire} --retire <id>, for: ${active}; then, on a later run once it reads inactive, ${delete} --delete <id>"
    [[ -n "$dead" ]] && BH_DETAIL+="; and ${dead}, already inactive"
  else
    BH_DETAIL="${subject} also holds ${dead}, inactive, which the host does not use; deleting it is the maintainer's call"
    BH_NEXT="${delete} --delete <id>, for: ${dead}"
  fi
  return 0
}

# bh_schema_statements
# The schema file on stdin without its blank lines and whole-line comments. A
# comment after a statement stays, since the same marks can sit inside a value.
bh_schema_statements() { sed -E '/^[[:space:]]*(--.*)?$/d'; }

# bh_schema_differs_only_in_comments <checksum>
# Whether the schema file a database was built from, known only by its
# checksum, says the same as this checkout's apart from comment lines. The
# built one is found among the file's recent committed versions. One not found
# there, or any failed read, counts as different.
bh_schema_differs_only_in_comments() {
  local file="${BH_SCHEMA_REPO}/database/schema.sql" commits commit sum built now
  commits="$(git -C "$BH_SCHEMA_REPO" log -n 30 --format=%H -- database/schema.sql 2>/dev/null)" || return 1
  for commit in $commits; do
    sum="$(git -C "$BH_SCHEMA_REPO" show "${commit}:database/schema.sql" 2>/dev/null | sha256sum | cut -d' ' -f1)" || continue
    [[ "$sum" == "$1" ]] || continue
    built="$(git -C "$BH_SCHEMA_REPO" show "${commit}:database/schema.sql" | bh_schema_statements)" || return 1
    now="$(bh_schema_statements < "$file")" || return 1
    [[ -n "$built" && "$built" == "$now" ]]
    return
  done
  return 1
}

# bh_verdict <step>
# Sets BH_TITLE, BH_STATE (DONE, PENDING, FAILED, UNKNOWN, N-A or INFO), BH_DETAIL and
# BH_NEXT, the command that finishes the step, from P alone.
bh_verdict() {
  local step="$1" t="$BH_TARGET" cred="${BH_CRED:-<operator credential file>}"
  local reached="${P[HOST_REACHED]:-unknown}" missing="" k
  # The redirect a named command takes: staging's credential file, and nothing
  # on production, whose password each command asks for at the terminal.
  local redir="< ${cred} "
  [[ "$t" == "production" ]] && redir=""
  BH_STATE=UNKNOWN; BH_DETAIL=""; BH_NEXT=""
  local self="${redir}bash scripts/bootstrap-host.sh --target ${t}"

  # Every host-side verdict needs the host to have answered. One that did not is
  # pending on the account step, which is the first thing a fresh instance lacks,
  # and unknown everywhere after it.
  host_gate() {
    if [[ "$reached" == "yes" ]]; then return 0; fi
    BH_STATE=UNKNOWN
    BH_DETAIL="the host did not answer as the shared account, so this was not read"
    BH_NEXT="$self"
    return 1
  }

  case "$step" in
    terraform)
      BH_TITLE="Terraform"
      local pending="" unread=""
      for k in shared:TF_PLAN_SHARED identity:TF_PLAN_IDENTITY "${t}:TF_PLAN"; do
        case "${P[${k#*:}]:-unknown}" in
          insync) ;;
          drift) pending+="${k%%:*} " ;;
          *) unread+="${k%%:*} " ;;
        esac
      done
      if [[ -n "$pending" ]]; then
        BH_STATE=PENDING; BH_DETAIL="pending changes in: ${pending% }"
      elif [[ -n "$unread" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="plan not read for: ${unread% }"
        for k in shared:TF_PLAN_SHARED identity:TF_PLAN_IDENTITY "${t}:TF_PLAN"; do
          if [[ -n "${P[${k#*:}_SAID]:-}" ]]; then BH_DETAIL+=" (${k%%:*}: ${P[${k#*:}_SAID]})"; fi
        done
      else
        BH_STATE=DONE; BH_DETAIL="no changes pending in shared, identity or ${t}"
      fi
      BH_NEXT="bash scripts/terraform-apply-all.sh --target ${t}"
      ;;

    pin)
      BH_TITLE="Pinned host key"
      case "${P[PIN]:-unknown}" in
        current) BH_STATE=DONE; BH_DETAIL="the pin matches the keys Lightsail reports for ${P[INSTANCE]:-the ${t} web instance}" ;;
        stale) BH_STATE=PENDING; BH_DETAIL="the pin is missing, stale, or still carries a previous address" ;;
        *) BH_STATE=UNKNOWN; BH_DETAIL="the pin was not checked" ;;
      esac
      if [[ "$BH_STATE" != DONE && -n "${P[PIN_SAID]:-}" ]]; then BH_DETAIL+=": ${P[PIN_SAID]}"; fi
      BH_NEXT="bash scripts/install-known-hosts.sh --target ${t}"
      ;;

    account)
      BH_TITLE="Shared account, sshd ports"
      BH_NEXT="$self"
      if [[ "$reached" == "no" ]]; then
        BH_STATE=PENDING
        local said="${P[HOST_PROBE_SAID]:-}"
        case "${P[HOST_PROBE]:-}" in
          sudo-refused)
            if [[ "$t" == "production" ]]; then
              BH_DETAIL="footbag logs in on the alias, but sudo refuses the password typed for this run. The account exists and is in use, so this is reported and never repaired: the bootstrap does not reset an existing account's password"
              BH_NEXT="check the typed password against the vault entry for the ${t} host account; once it is accepted, bash scripts/rotate-host-password.sh --target ${t} changes it"
            else
              BH_DETAIL="footbag logs in on the alias, but sudo refuses the password on line 1 of ${cred}. The account exists and is in use, so this is reported and never repaired: the bootstrap does not reset an existing account's password"
              BH_NEXT="check line 1 of ${cred} against the vault entry for the ${t} host account; once the right one is on line 1, bash scripts/rotate-host-password.sh --target ${t} changes it"
            fi
            ;;
          login-refused)
            BH_DETAIL="the host refuses footbag's key (${said:-no reason given}); a fresh instance has no footbag account yet, and its first login is ec2-user"
            ;;
          unreachable)
            BH_DETAIL="nothing answered as footbag on the alias's port (${said:-no reason given}); a fresh instance may still be booting, and its first login is ec2-user"
            ;;
          *)
            BH_DETAIL="the shared footbag account does not answer on the alias with its sudo password (a fresh instance: first login is ec2-user)"
            ;;
        esac
      elif [[ "$reached" != "yes" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the host was not probed"
      else
        [[ "${P[ACCOUNT_WHEEL]:-}" == "yes" ]] || missing+="footbag in wheel; "
        [[ "${P[ACCOUNT_KEYS]:-0}" =~ ^[1-9][0-9]*$ ]] || missing+="an authorized key on footbag; "
        # Both the configuration sshd would run and the sockets the running daemon
        # holds: a drop-in written and never reloaded names 2222 in the first and
        # leaves nothing listening there.
        bh_has_word "${P[SSHD_PORTS]:-}" 22 || missing+="sshd configured on 22; "
        bh_has_word "${P[SSHD_PORTS]:-}" 2222 || missing+="sshd configured on 2222; "
        bh_has_word "${P[SSHD_LISTEN]:-}" 22 || missing+="sshd listening on 22 (listening on: ${P[SSHD_LISTEN]:-nothing}); "
        bh_has_word "${P[SSHD_LISTEN]:-}" 2222 || missing+="sshd listening on 2222 (listening on: ${P[SSHD_LISTEN]:-nothing}); "
        if [[ -z "$missing" ]]; then
          BH_STATE=DONE; BH_DETAIL="footbag logs in with its key, sudo takes its password, in wheel; sshd listens on ${P[SSHD_LISTEN]}"
        else
          BH_STATE=PENDING; BH_DETAIL="missing: ${missing%; }"
        fi
      fi
      ;;

    packages)
      BH_TITLE="Host tools"
      BH_NEXT="$self"
      host_gate || return 0
      [[ "${P[DOCKER_ACTIVE]:-}" == "active" && "${P[DOCKER_ENABLED]:-}" == "enabled" ]] || missing+="docker running and enabled; "
      local want="${P[PIN_COMPOSE_VERSION]:-}" have="${P[COMPOSE_VERSION]:-none}"
      local pin_sqlite="${P[PIN_SQLITE_VERSION]:-}" pin_docker="${P[PIN_DOCKER_ENGINE_HOST]:-}" pin_al="${P[PIN_AMAZON_LINUX_RELEASE]:-}"
      # Every required package is pinned, and a tool at any other version than
      # its pin holds the row pending, on staging as on production. A release
      # newer than the pin holds it pending too: the bootstrap brings a new host
      # back to the pin, and refuses one already set up.
      local al_have="${P[AL_RELEASE]:-}"
      pin_check() { # <label> <pin> <have, empty when absent>
        [[ -n "$2" && -n "$3" && "$3" == "$2" ]] || missing+="$1 ${2:-<unpinned>} (host has ${3:-none}); "
      }
      local have_compose=""; [[ "$have" != none ]] && have_compose="v${have#v}"
      pin_check "Compose plugin" "$want" "$have_compose"
      pin_check "sqlite3" "$pin_sqlite" "${P[SQLITE_VERSION]:-}"
      pin_check "docker" "$pin_docker" "${P[DOCKER_RPM]:-}"
      pin_check "Amazon Linux" "$pin_al" "$al_have"
      # The pinned sqlite3 replaces the distribution's package. Left installed,
      # it holds sqlite-libs at its own version, off the pinned release, even
      # where sqlite3 itself reads at its pin; an unread value is not an answer.
      [[ "${P[DNF_LEFT]:-}" == "0" ]] \
        || missing+="every package at the pinned release (dnf lists ${P[DNF_LEFT]:-unread} at ${pin_al:-the pin}); "
      [[ "${P[DISTRO_SQLITE]:-}" == "no" ]] \
        || missing+="the distribution sqlite package removed (it holds sqlite-libs off the pinned release; host reads ${P[DISTRO_SQLITE]:-unread}); "
      [[ "${P[RSYNC]:-}" == "yes" ]] || missing+="rsync; "
      [[ "${P[AWSCLI]:-}" == "yes" ]] || missing+="the aws CLI; "
      if [[ -z "$missing" ]]; then
        BH_STATE=DONE; BH_DETAIL="docker ${P[DOCKER_RPM]:-$pin_docker} running, Compose ${have_compose:-$want}, sqlite3 ${P[SQLITE_VERSION]:-$pin_sqlite}, Amazon Linux ${al_have:-$pin_al}, rsync, aws"
      else
        BH_STATE=PENDING; BH_DETAIL="missing: ${missing%; }"
      fi
      ;;

    layout)
      BH_TITLE="/srv/footbag and env file"
      BH_NEXT="$self"
      host_gate || return 0
      [[ "${P[SRV_DIR]:-absent}" == root:root* ]] || missing+="/srv/footbag root-owned (${P[SRV_DIR]:-absent}); "
      [[ "${P[ENV_FILE]:-absent}" == "root:root 600" ]] || missing+="/srv/footbag/env root:root 600 (${P[ENV_FILE]:-absent}); "
      if [[ -z "$missing" ]]; then
        BH_STATE=DONE; BH_DETAIL="/srv/footbag root-owned, env file root:root 600"
      else
        BH_STATE=PENDING; BH_DETAIL="missing: ${missing%; }"
      fi
      ;;

    envrecord)
      BH_TITLE="Host environment record"
      BH_NEXT="${redir}bash scripts/set-host-env.sh --target ${t}"
      host_gate || return 0
      # The record naming the environment is what every later step asks the host
      # first, but the file holds every value the runtime reads, so the row reads
      # done only on the verifier that holds each one against what Terraform
      # publishes and the committed host config.
      case "${P[FOOTBAG_ENV]:-}" in
        "$t")
          case "${P[HOST_ENV_VERIFY]:-}" in
            ok) BH_STATE=DONE; BH_DETAIL="the host records FOOTBAG_ENV=${t}, and scripts/verify-host-env.sh passes" ;;
            fail) BH_STATE=PENDING
                  BH_DETAIL="the host records FOOTBAG_ENV=${t}, but scripts/verify-host-env.sh fails: ${P[HOST_ENV_VERIFY_SAID]:-a value on the host differs from what the estate declares}"
                  BH_NEXT="${redir}bash scripts/verify-host-env.sh --target ${t}   (each FAIL names its fix; most are closed by a deploy)" ;;
            *) BH_STATE=UNKNOWN
               BH_DETAIL="the host records FOOTBAG_ENV=${t}; the host env verifier was not run, so the rest of the file was not checked"
               BH_NEXT="${redir}bash scripts/verify-host-env.sh --target ${t}" ;;
          esac
          ;;
        "") BH_STATE=PENDING; BH_DETAIL="the host records no FOOTBAG_ENV" ;;
        *) BH_STATE=PENDING
           BH_DETAIL="the host records FOOTBAG_ENV=${P[FOOTBAG_ENV]}: this alias reaches the other environment's host"
           BH_NEXT="check the HostName for footbag-${t} in ~/.ssh/config; nothing may run against this host as ${t}" ;;
      esac
      ;;

    dbdir)
      BH_TITLE="Database directory"
      BH_NEXT="$self"
      host_gate || return 0
      if [[ "${P[DB_DIR]:-absent}" == "${BH_APP_UID}:${BH_APP_UID}" ]]; then
        BH_STATE=DONE; BH_DETAIL="/srv/footbag/db owned ${BH_APP_UID}:${BH_APP_UID}"
      else
        BH_STATE=PENDING; BH_DETAIL="/srv/footbag/db is ${P[DB_DIR]:-absent}, not ${BH_APP_UID}:${BH_APP_UID}"
      fi
      ;;

    credentials)
      BH_TITLE="Host credential chain"
      host_gate || return 0
      local installer="scripts/install-host-credentials.sh --target ${t}"
      if [[ "${P[CRED_CHAIN]:-fail}" != "ok" ]]; then
        BH_STATE=PENDING; BH_DETAIL="the host does not resolve its runtime role"
        BH_NEXT="${redir}bash ${installer} --rotate   (mints a key: the maintainer's call; a replacement carries the old host's)"
      elif [[ "${P[IAM_SRC_KEYS]-unknown}" == "unknown" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the host resolves its runtime role; the user's keys were not read"
      elif [[ -z "${P[CRED_KEY_ID]:-}" ]]; then
        BH_STATE=UNKNOWN
        BH_DETAIL="the host resolves its runtime role, but the key id it holds reads empty, so the user's keys cannot be told apart and none is retired"
        BH_NEXT="${redir}bash ${installer} --rotate   (gives the host a key whose id it records)"
      else
        bh_extra_keys_verdict "${P[IAM_SRC_KEYS]}" "${P[IAM_SRC_INACTIVE]:-}" "${P[CRED_KEY_ID]}" \
          "the host resolves its runtime role with ${P[CRED_KEY_ID]}, the user's only key" \
          "the host resolves its chain; the user" "${redir}bash ${installer}" "bash ${installer}"
      fi
      ;;

    cwagent)
      BH_TITLE="CloudWatch agent"
      host_gate || return 0
      local cw="scripts/install-cwagent-${t}.sh" want="${P[PIN_CWAGENT_VERSION]:-}"
      if [[ "${P[CWAGENT_ACTIVE]:-}" != "active" || "${P[CWAGENT_ENABLED]:-}" != "enabled" ]]; then
        # A stopped agent is a failure with a cause, and the cause decides the
        # remedy: only refused credentials, or a host holding none of the
        # publisher's keys, call for a new key. A config the agent cannot
        # translate, or anything else, is diagnosed and re-installed in place.
        local why="${P[CWAGENT_LAST_ERROR]:-}" state="${P[CWAGENT_ACTIVE]:-unknown}"
        BH_STATE=FAILED
        if [[ "$why" =~ AccessDenied|403|ExpiredToken|InvalidClientTokenId|SignatureDoesNotMatch|UnrecognizedClient ]] \
            || { [[ "${P[IAM_CW_KEYS]-unknown}" != "unknown" && "${P[IAM_CW_INACTIVE]-unknown}" != "unknown" ]] \
                   && ! bh_cwagent_key_in_service; }; then
          BH_DETAIL="the agent is ${state}: its credentials do not publish${why:+ (${why})}"
          BH_NEXT="${redir}bash ${cw} --rotate"
        else
          BH_DETAIL="the agent is ${state} (${P[CWAGENT_SUBSTATE]:-?}, ${P[CWAGENT_NRESTARTS]:-?} restarts): ${why:-no error in its log}"
          BH_NEXT="${redir}bash scripts/diagnose-cwagent.sh --target ${t}, then ${redir}bash ${cw} --upgrade"
        fi
      elif [[ -z "$want" || "${P[CWAGENT_VERSION]:-}" != "$want" ]]; then
        BH_STATE=PENDING; BH_DETAIL="the agent runs ${P[CWAGENT_VERSION]:-an unknown version}, not the pinned ${want:-<unpinned>}"
        # A version bump is a package change, not a credential change: a host
        # holding one of the publisher's keys keeps it.
        if bh_cwagent_key_in_service; then
          BH_NEXT="${redir}bash ${cw} --upgrade"
        else
          BH_NEXT="${redir}bash ${cw} --rotate"
        fi
      elif [[ "${P[CW_METRICS]:-unknown}" == "unknown" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the agent runs; whether its metrics arrive where the alarms read them was not read${P[CW_METRICS_SAID]:+: ${P[CW_METRICS_SAID]}}"
        BH_NEXT="bash scripts/verify-cwagent-metrics.sh --target ${t}"
      elif [[ "${P[CW_METRICS]}" != "ok" ]]; then
        BH_STATE=PENDING; BH_DETAIL="the agent runs, but its metrics are not arriving where the alarms read them${P[CW_METRICS_SAID]:+: ${P[CW_METRICS_SAID]}}"
        BH_NEXT="bash scripts/verify-cwagent-metrics.sh --target ${t}   (allow a few minutes after an install)"
      elif [[ "${P[IAM_CW_KEYS]-unknown}" == "unknown" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the agent publishes; the publisher's keys were not read"
      elif [[ -z "${P[CWAGENT_KEY_ID]:-}" ]]; then
        BH_STATE=UNKNOWN
        BH_DETAIL="the agent publishes, but the key id the host holds reads empty, so the publisher's keys cannot be told apart and none is retired"
        BH_NEXT="${redir}bash ${cw} --rotate"
      elif [[ "${P[IAM_CW_INACTIVE]-unknown}" == "unknown" ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the agent publishes; which of the publisher's keys are inactive was not read"
      elif ! bh_cwagent_key_in_service; then
        # Metrics read within their window can still be the last ones a key
        # published before it was deactivated or deleted, so the agent's key is
        # held to the publisher's active keys rather than judged by them.
        BH_STATE=FAILED
        BH_DETAIL="the agent holds ${P[CWAGENT_KEY_ID]}, which is not one of the publisher's active keys, so it cannot go on publishing; a new key is the maintainer's call"
        BH_NEXT="${redir}bash ${cw} --rotate   (mints a key: the maintainer's call)"
      else
        bh_extra_keys_verdict "${P[IAM_CW_KEYS]}" "${P[IAM_CW_INACTIVE]:-}" "${P[CWAGENT_KEY_ID]}" \
          "agent ${want} running, metrics arriving, publishing with the publisher's only key" \
          "the agent publishes; the publisher" "${redir}bash ${cw}" "bash ${cw}"
      fi
      ;;

    deploy)
      BH_TITLE="Deployed runtime"
      if [[ "$t" == "staging" ]]; then
        BH_NEXT="./deploy_to_aws.sh --target staging --from-csv"
      else
        case "${P[MARKER]:-unknown}" in
          true) BH_NEXT="$self   (production is live, so the rebuild deploy is refused for good: on a host with no database it installs the release without starting it, restores the database with scripts/restore-db.sh --onto-empty, whose erasure replay runs before the site serves, then runs ./deploy_to_aws.sh --target production)" ;;
          false) BH_NEXT="./deploy_to_aws.sh --target production --all-data -W" ;;
          *) BH_NEXT="read the production-live marker first (scripts/production-live-marker.sh --status --profile <profile>): it decides between the rebuild deploy and a restore" ;;
        esac
      fi
      host_gate || return 0
      # A restore whose erasure replay did not finish holds the site down by
      # design, and no deploy brings it back; the replay's own resume does.
      if [[ "${P[REPLAY_PENDING]:-no}" == "yes" ]]; then
        BH_STATE=PENDING
        BH_DETAIL="a restore's erasure replay is pending on the host, so the site is held down and backups are paused"
        BH_NEXT="${redir}bash scripts/restore-db.sh --target ${t} --resume-erasure-replay"
        return 0
      fi
      local svc health
      for svc in "${BH_CONTAINERS[@]}"; do
        health="$(bh_container_health "$svc")"
        [[ "$health" == Up*"(healthy)"* ]] || missing+="${svc} (${health}); "
      done
      local drivers="${P[LOG_DRIVERS]:-}"
      for svc in "${BH_LOGGING_CONTAINERS[@]}"; do
        grep -qE "(^|[[:space:]])[^[:space:]]*[-_]?${svc}([-_][0-9]+)?:awslogs([[:space:]]|$)" <<< "$drivers" \
          || missing+="${svc} shipping logs to CloudWatch; "
      done
      [[ "${P[SERVICE_ENABLED]:-}" == "enabled" ]] || missing+="footbag.service enabled at boot; "
      if [[ -n "$missing" ]]; then
        BH_STATE=PENDING; BH_DETAIL="not yet: ${missing%; }"
        return 0
      fi
      BH_STATE=DONE; BH_DETAIL="web, worker, image and nginx healthy; logs shipping; the service starts at boot"
      # A healthy runtime on a database built from another schema file is a
      # release whose code will meet tables it does not expect, because a
      # code-only deploy never reapplies the schema. While the environment's
      # database is still rebuilt rather than migrated (staging always,
      # production until it goes live) the cure is the rebuild the first deploy
      # already is, so the step is not done. A live production takes schema
      # changes by migration instead, which the deploy's own drift check owns.
      if [[ "$t" == "staging" || "${P[MARKER]:-unknown}" == "false" ]]; then
        local want_schema have_schema="${P[DB_SCHEMA_BASELINE]:-unread}"
        want_schema="$(sha256sum "${BH_SCHEMA_REPO}/database/schema.sql" 2>/dev/null | cut -d' ' -f1)"
        if [[ -z "$want_schema" || "$have_schema" == "unread" ]]; then
          BH_STATE=UNKNOWN
          BH_DETAIL="containers healthy, but which database/schema.sql the deployed database was built from could not be compared"
          BH_NEXT="$self --status   (re-read; the closing report names the read that failed)"
        elif [[ "$have_schema" != "$want_schema" ]] && ! bh_schema_differs_only_in_comments "$have_schema"; then
          BH_STATE=PENDING
          BH_DETAIL="containers healthy, but the deployed database was built from a different database/schema.sql; the rebuild replaces every account on it, a first administrator included"
        fi
      fi
      ;;

    origintls)
      BH_TITLE="Origin TLS certificate"
      BH_NEXT="$self"
      if [[ "$t" == "staging" ]]; then
        BH_STATE=N-A; BH_DETAIL="staging has no custom domain, so its hop stays plaintext by design"; BH_NEXT=""
        return 0
      fi
      local copied="${P[ORIGIN_COPY]:-unknown}"
      case "$copied" in
        absent|none)
          BH_STATE=N-A; BH_DETAIL="no origin certificate has been issued yet"; BH_NEXT=""
          return 0 ;;
        unknown)
          BH_STATE=UNKNOWN
          BH_DETAIL="the certificate copy in Parameter Store was not read${P[ORIGIN_COPY_SAID]:+: ${P[ORIGIN_COPY_SAID]}}"
          BH_NEXT="$self --status"
          return 0 ;;
      esac
      host_gate || return 0
      local disk="${P[ORIGIN_CERT_FP]:-}" served="${P[ORIGIN_CERT_SERVED]:-}"
      if [[ -z "$disk" ]]; then
        BH_STATE=PENDING; BH_DETAIL="the certificate is in Parameter Store but not on this host"
      elif [[ "$disk" != "$copied" ]]; then
        # The bootstrap's restore replaces an older certificate for the same
        # name, as a host restored from a snapshot taken before a renewal holds,
        # and refuses a newer one, which may be a renewal whose copy failed.
        BH_STATE=PENDING; BH_DETAIL="the Parameter Store copy differs from the certificate on this host; the bootstrap restores the copy over an older certificate for the same name and refuses any other"
      elif [[ "$served" != "$disk" || "${P[ORIGIN_CERT_TIMER]:-}" != "enabled active" || "${P[ORIGIN_COPY_HOOK]:-}" != "yes" ]]; then
        BH_STATE=PENDING
        BH_DETAIL="the copied certificate is on this host, but nginx serves '${served:-nothing}' on 443, certbot-renew.timer reads '${P[ORIGIN_CERT_TIMER]:-unread}' and the copy hook is $([[ "${P[ORIGIN_COPY_HOOK]:-}" == yes ]] && echo installed || echo absent)"
      elif [[ ! "${P[ORIGIN_CERT_DAYS]:-}" =~ ^[0-9]+$ || "${P[ORIGIN_CERT_DAYS]}" == 0 ]]; then
        # Served, copied and renewing on paper, yet expired or unreadable: the
        # renewal has been failing, and CloudFront refuses the hop.
        BH_STATE=PENDING
        BH_DETAIL="the certificate on this host has expired or its expiry was not read ('${P[ORIGIN_CERT_DAYS]:-unread}' days left), so its renewal is failing"
        BH_NEXT="${redir}bash scripts/provision-origin-tls.sh --target ${t} --status"
      else
        BH_STATE=DONE; BH_DETAIL="served from the Parameter Store copy, renewal timer active"
      fi
      ;;

    backup)
      BH_TITLE="Backup timer"
      BH_NEXT="${redir}bash scripts/install-backup-timer.sh --target ${t}"
      host_gate || return 0
      if [[ "${P[TIMER_ACTIVE]:-}" != "active" || "${P[TIMER_ENABLED]:-}" != "enabled" ]]; then
        BH_STATE=PENDING; BH_DETAIL="footbag-backup.timer is ${P[TIMER_ACTIVE]:-unknown} / ${P[TIMER_ENABLED]:-unknown}"
        return 0
      fi
      # The same install puts the weekly restore test in place, the only
      # proof between drills that a backup restores; a host with backups and
      # no restore test is not done.
      if [[ "${P[RESTORE_TEST_ACTIVE]:-}" != "active" || "${P[RESTORE_TEST_ENABLED]:-}" != "enabled" ]]; then
        BH_STATE=PENDING; BH_DETAIL="footbag-restore-test.timer is ${P[RESTORE_TEST_ACTIVE]:-unknown} / ${P[RESTORE_TEST_ENABLED]:-unknown}"
        return 0
      fi
      # The timer running is not the backups landing: what the step exists to
      # produce is an object in the bucket, recent enough that the backup-age
      # alarm is quiet.
      local age="${P[BACKUP_AGE]:-unknown}"
      local inspect="bash scripts/host-diagnostics.sh --target ${t} systemd   (the backup service's journal says why its runs fail)"
      if [[ "$age" == "none" ]]; then
        BH_STATE=PENDING; BH_DETAIL="the timer is active and enabled, but the bucket holds no backup from today or yesterday"
        BH_NEXT="$inspect"
      elif [[ ! "$age" =~ ^[0-9]+$ ]]; then
        BH_STATE=UNKNOWN; BH_DETAIL="the timer is active and enabled; the newest backup object was not read"
        BH_NEXT=""
      elif (( age > BH_BACKUP_LIMIT )); then
        BH_STATE=PENDING; BH_DETAIL="the timer is active and enabled, but the newest backup is ${age}s old, older than $(( BH_BACKUP_LIMIT / 60 )) minutes"
        BH_NEXT="$inspect"
      else
        BH_STATE=DONE; BH_DETAIL="footbag-backup.timer active and enabled; the newest backup is ${age}s old"
      fi
      ;;

    feeds)
      BH_TITLE="Notification feeds"
      BH_NEXT="${redir}bash scripts/activate-notification-feeds.sh --target ${t} --state on"
      case "${P[FEEDS_FLAG]:-unknown}" in
        false) BH_STATE=N-A; BH_DETAIL="enable_feed_queues is off in the values file"; BH_NEXT="" ;;
        true)
          # Subscribed in Terraform state is half of it: the worker polls only the
          # queues whose URLs the host holds, and the activation's deploy is what
          # puts them there.
          case "${P[TF_SES_SUBSCRIPTION]:-unknown}" in
            present)
              if [[ "$reached" != "yes" ]]; then
                BH_STATE=UNKNOWN; BH_DETAIL="on in the values file and subscribed in Terraform state; the host was not read for its queue URLs"
              elif [[ "${P[FEED_SES_QUEUE]:-}" == "set" && "${P[FEED_ALARM_QUEUE]:-}" == "set" ]]; then
                BH_STATE=DONE; BH_DETAIL="on in the values file, subscribed in Terraform state, and the host holds both queue URLs"
              else
                BH_STATE=PENDING
                BH_DETAIL="subscribed in Terraform state, but the host holds SES_FEEDBACK_QUEUE_URL ${P[FEED_SES_QUEUE]:-unset} and ALARM_QUEUE_URL ${P[FEED_ALARM_QUEUE]:-unset}, so the worker polls nothing"
              fi
              ;;
            absent) BH_STATE=PENDING; BH_DETAIL="on in the values file, but no queue is subscribed in Terraform state" ;;
            *) BH_STATE=UNKNOWN; BH_DETAIL="on in the values file; Terraform state was not read" ;;
          esac
          ;;
        *) BH_STATE=UNKNOWN; BH_DETAIL="the values file could not be read" ;;
      esac
      ;;

    sshd)
      BH_TITLE="sshd posture"
      host_gate || return 0
      if [[ "${P[SSHD_REVERT_PENDING]:-no}" == "yes" ]]; then
        BH_STATE=PENDING; BH_DETAIL="a hardening change is applied but unconfirmed, and its revert timer is running"
        BH_NEXT="${redir}bash scripts/harden-sshd.sh --target ${t} --confirm"
      elif [[ "$(bh_sorted_words "${P[SSHD_PORTS]:-}")" != "$(bh_sorted_words "${P[SSHD_LISTEN]:-}")" ]]; then
        # sshd -T reads the configuration a daemon would start with; the sockets
        # are what the running one holds. Apart, the posture read above is the
        # file's, not the daemon's, which has not been reloaded since it changed.
        BH_STATE=PENDING
        BH_DETAIL="sshd's configuration names ports '${P[SSHD_PORTS]:-}', but the running daemon listens on '${P[SSHD_LISTEN]:-nothing}': it has not been reloaded since its configuration changed"
        BH_NEXT="${redir}bash scripts/harden-sshd.sh --target ${t} --apply"
      elif [[ "${P[SSHD_ROOT]:-}" == "no" && "${P[SSHD_PASSWORD]:-}" == "no" && "${P[SSHD_KBD]:-}" == "no" ]]; then
        BH_STATE=DONE; BH_DETAIL="root, password and keyboard-interactive login all refused; the running daemon listens on ${P[SSHD_LISTEN]}"
      else
        BH_STATE=PENDING
        BH_DETAIL="permitrootlogin ${P[SSHD_ROOT]:-?}, passwordauthentication ${P[SSHD_PASSWORD]:-?}, kbdinteractiveauthentication ${P[SSHD_KBD]:-?}"
        BH_NEXT="${redir}bash scripts/harden-sshd.sh --target ${t} --apply"
      fi
      ;;

    swap)
      BH_TITLE="Swap"
      BH_NEXT="$self   (the host-tools step and every deploy provision the swap file; the bootstrap's closing reboot retires compressed swap on staging)"
      host_gate || return 0
      [[ "${P[SWAPFILE]:-}" == "yes" ]] || missing+="the disk swap file; "
      if [[ "$t" == "staging" ]]; then
        [[ "${P[ZRAM_ACTIVE]:-}" == "no" ]] || missing+="compressed in-RAM swap still active (suppressed: ${P[ZRAM_SUPPRESSED]:-?}; takes a reboot); "
      fi
      if [[ -z "$missing" ]]; then
        BH_STATE=DONE; BH_DETAIL="disk swap file active"
        if [[ "$t" == "staging" ]]; then BH_DETAIL+="; no compressed in-RAM swap"; fi
      else
        BH_STATE=PENDING; BH_DETAIL="not yet: ${missing%; }"
      fi
      ;;

    operatorkeys)
      BH_TITLE="Administrator keys"
      BH_NEXT="${redir}bash scripts/authorize-operator-key.sh --target ${t} --account footbag --operator '<name>' --key-line '<key>'   (once per administrator)"
      host_gate || return 0
      BH_STATE=INFO
      BH_DETAIL="${P[ACCOUNT_KEYS]:-0} key(s) on footbag. No record lists the administrators' keys, so who else needs one is not checkable here"
      ;;

    snapshot)
      BH_TITLE="Recent host snapshot"
      BH_NEXT="bash scripts/verify-host-snapshots.sh --target ${t}   (the daily automatic snapshot appears within a day of the instance's creation)"
      case "${P[SNAPSHOT]:-unknown}" in
        ok) BH_STATE=DONE; BH_DETAIL="an automatic snapshot younger than a day and two hours" ;;
        # Not pending: nothing is left to run. Not done either: nothing has yet
        # proved the add-on takes snapshots of this instance.
        due) BH_STATE=INFO; BH_DETAIL="not yet due: ${P[SNAPSHOT_INSTANCE]} is new and its AutoSnapshot add-on is Enabled; the first automatic snapshot is due by ${P[SNAPSHOT_DUE]}" ;;
        fail) BH_STATE=PENDING; BH_DETAIL="no automatic snapshot younger than a day and two hours${P[SNAPSHOT_SAID]:+: ${P[SNAPSHOT_SAID]}}" ;;
        *) BH_STATE=UNKNOWN; BH_DETAIL="not read${P[SNAPSHOT_SAID]:+: ${P[SNAPSHOT_SAID]}}" ;;
      esac
      ;;

    *)
      BH_TITLE="$step"; BH_STATE=UNKNOWN; BH_DETAIL="no such step"
      ;;
  esac
  return 0
}

# The milestone-gated steps, which the bootstrap names and stops before. Each
# waits on an event no script can decide, so running it here would be running it
# early, and skipping it in silence would leave it forgotten.
bh_milestones() {
  local t="$1"
  echo "Stopped before the milestone-gated steps, which run when their milestone arrives:"
  if [[ "$t" == "production" ]]; then
    echo "  - payments activation (at the payments-activation milestone):"
    echo "      bash scripts/activate-payments.sh \\"
    echo "        --target production --profile <prod-profile>"
    echo "  - first admin (once, on a production with no administrator):"
    echo "      bash scripts/admin-bootstrap-token.sh --target production \\"
    echo "        --profile <prod-profile> provision"
    echo "  - cutover login alarm (pass 1 of the production-readiness sitting only):"
    echo "      bash scripts/set-terraform-gate.sh --target production \\"
    echo "        --gate enable_cutover_login_alarm --state on"
  else
    echo "  - payments activation, first admin and the cutover login alarm are"
    echo "    production steps; staging runs the stub payment adapter and takes its"
    echo "    administrators from the dev bootstrap."
  fi
  echo "  - each alarm gate still off (once the metric it watches is arriving: arming"
  echo "    earlier pages at once), each alarm email subscription not confirmed by"
  echo "    its link, and GuardDuty: their rows, each with its command, are in"
  local redir="< ${BH_CRED:-<credential file>} "
  [[ "$t" == "production" ]] && redir=""
  echo "      ${redir}bash scripts/bringup-status.sh --target ${t} --profile <profile>"
}
