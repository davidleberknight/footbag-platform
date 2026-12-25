#!/usr/bin/env bash
# bringup-status.sh
#
# Read-only status view of the environment bring-up sequence: host env file,
# terraform sync, payments activation, backup pipeline, SES feedback loop,
# first admin, cutover login alarm, and the deployed runtime (all four
# containers healthy), then one row per host bootstrap step: the pinned host
# key, the shared account and sshd ports, the host tools, the layout, the
# environment record, the database directory, the host credential chain, the
# CloudWatch agent, log shipping and start at boot, the sshd posture, swap, the
# administrators' keys and a recent host snapshot. Each step is
# reported as DONE / PENDING / FAILED / UNKNOWN / N-A / INFO with the exact next
# command when something is pending, so the operator never has to remember
# the sequence. The script mutates nothing and always exits 0 (usage errors
# excepted); it is a dashboard, not a gate.
#
# Probes, each skippable and each tolerant (unreachable = UNKNOWN, never a
# crash):
#   remote     one ssh session: /srv/footbag/env contents, backup-timer state
#              and container summary, read through the shared wire in
#              lib/host-env-remote.sh. That wire needs the sudo password as
#              line one of stdin, so without a credential file this probe
#              reports as not-run rather than prompting or hanging: a dashboard
#              that blocks on a password is not a dashboard.
#   terraform  local: plan -detailed-exitcode for drift, state list for the
#              gated resources (backup-stale alarm, cutover login alarm,
#              SES feedback subscription)
#   bootstrap  a second ssh session reading the bootstrap status half, the pin
#              check, the source-profile and agent-publisher users' keys, the
#              agent's metrics, the automatic snapshot and the feeds flag in the
#              values file (scripts/internal/bootstrap-host-steps.sh)
#   aws        with --profile: Stripe key parameter mode (placeholder, test
#              or live; the value itself is never printed), first-admin
#              bootstrap-token presence and age, BackupAgeMinutes datapoint recency,
#              the state of the environment's two encryption keys, the
#              production-live marker, the container-monitor heartbeat, the
#              alarm email subscriptions, the GuardDuty detectors and whether
#              the origin hop is encrypted
#
# Usage. On staging the remote probe reads the sudo password from stdin, line 1,
# from the file that follows the account the alias connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs.
# Production's password is never filed: the probe asks for it once at the
# terminal.
#
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/bringup-status.sh --target staging
#   bash scripts/bringup-status.sh --target production --profile <prod-profile>
#   scripts/bringup-status.sh --target production --skip-terraform --skip-remote
#
# Synthetic mode (CI tests only; operators never use this):
#   --probe-file <path> supplies every probe result as KEY=VALUE lines and
#   skips ssh, terraform, and aws entirely.
#   BRINGUP_STATUS_TF_ROOT replaces the terraform/ directory the terraform
#   probe reads, and BRINGUP_STATUS_RECONFIRM_CMD the subscription status
#   script the aws probe runs; each is announced on stderr.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/host-env-expectations.sh
source "${SCRIPT_DIR}/lib/host-env-expectations.sh"
# shellcheck source=lib/email-template-digest.sh
source "${SCRIPT_DIR}/lib/email-template-digest.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# The host bootstrap's steps and what proves each, shared with
# scripts/bootstrap-host.sh so the two never disagree about "done".
# shellcheck source=lib/tool-versions.sh
source "${SCRIPT_DIR}/lib/tool-versions.sh"
# shellcheck source=internal/bootstrap-host-steps.sh
source "${SCRIPT_DIR}/internal/bootstrap-host-steps.sh"

TARGET=""
AWS_PROFILE_ARG=""
PROBE_FILE=""
SKIP_REMOTE=0
SKIP_AWS=0
SKIP_TF=0
HOST_ENV_PATH="/srv/footbag/env"

# A suggested command naming a placeholder would not be pasteable, so it names
# the real file, and which file that is comes from the one shared rule rather
# than from a second copy of it here: the account the alias connects as picks the
# pair, the target picks the file within it. Falls back to a placeholder only
# when the rule itself could not run, which is the one case where naming a file
# would be a guess. Production names no file: its password is asked for at the
# terminal, so its commands carry no redirect at all, never a bare `< `.
operator_cred_file() {
  if operator_credential_select "footbag-${TARGET}" "$TARGET" 2>/dev/null; then
    echo "$OPERATOR_CREDENTIAL_DISPLAY"
  else
    echo "~/AWS/<your credential file>"
  fi
}
# The redirect a suggested command starts with, ending in a space, or nothing
# on production.
cred_redirect() {
  [[ "$TARGET" == production ]] && return 0
  printf '< %s ' "$(operator_cred_file)"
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
    --probe-file)
      PROBE_FILE="${2:-}"
      shift 2 || { echo "ERROR: --probe-file requires an argument" >&2; exit 2; }
      ;;
    --skip-remote) SKIP_REMOTE=1; shift ;;
    --skip-aws) SKIP_AWS=1; shift ;;
    --skip-terraform) SKIP_TF=1; shift ;;
    --help|-h)
      # Bounded by the first `set -eu` rather than a line number, so editing
      # the header cannot silently truncate the help text.
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

require_target "$TARGET" staging production || exit 2

# One closing report from here on, on stderr, so the status rows on stdout stay
# as the callers and tests that read them expect. Sourced after the usage
# checks, so a usage error keeps its plain exit 2.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

SSH_ALIAS="footbag-$TARGET"
BH_TARGET="$TARGET"
bh_announce_seams

# -----------------------------------------------------------------------------
# Probe results. Everything defaults to unknown; live probes (or the probe
# file) overwrite what they can determine.
# -----------------------------------------------------------------------------
declare -A P=(
  [ENV_FETCHED]=no
  [DEPLOYED_EMAIL_TEMPLATES]=""
  [ENV_TRUST_PROXY]=""
  [ENV_BACKUP_S3_BUCKET]=unset
  [ENV_PAYMENT_ADAPTER]=""
  [ENV_PAYMENTS_ARMED]=""
  [ENV_EMAIL_SEND_ARMED]=""
  [ENV_WEBHOOK_SECRET]=unset
  [ENV_WEBHOOK_SECRET_PREVIOUS]=unset
  [SSM_PRODUCTION_LIVE]=unknown
  [TIMER_ACTIVE]=unknown
  [CONTAINERS]=unknown
  [TF_PLAN]=unknown
  [TF_PLAN_SHARED]=unknown
  [TF_PLAN_IDENTITY]=unknown
  [TF_BACKUP_ALARM]=unknown
  [TF_CUTOVER_ALARM]=unknown
  [TF_SES_SUBSCRIPTION]=unknown
  [SSM_STRIPE_KEY]=unknown
  [SSM_BOOTSTRAP_TOKEN]=unknown
  [DB_ADMINS]=unknown
  [CW_BACKUP_METRIC]=unknown
  [CW_MONITOR_HEARTBEAT]=unknown
  [ORIGIN_HOP]=unknown
  [GATES_OFF]=unknown
  [SUBS_STATE]=unknown
  [SUBS_DETAIL]=""
  [GUARDDUTY]=unknown
  [GUARDDUTY_OFF_IN]=""
  [GUARDDUTY_SWITCH]=unknown
  [KMS_MAIN]=unknown
  [KMS_JWT]=unknown
  # Why a read did not answer, in the tool's own words, so an unread row names
  # its cause rather than guessing one.
  [SUBS_WHY]=""
  [GD_WHY]=""
  [KMS_WHY]=""
  [ORIGIN_WHY]=""
  [TF_WHY]=""
)
HEARTBEAT_WHY=""

if [[ -n "$PROBE_FILE" ]]; then
  if [[ ! -f "$PROBE_FILE" ]]; then
    cr_error "--probe-file path '$PROBE_FILE' does not exist"
    cr_finish_with 2 FAILED
  fi
  while IFS= read -r line; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]]; then
      P["${BASH_REMATCH[1]}"]="${BASH_REMATCH[2]}"
    fi
  done < "$PROBE_FILE"
  PROBES_RUN="probe-file"
else
  PROBES_RUN=""

  # --- remote probe ---------------------------------------------------------
  # Skipped rather than fatal when there is no credential file on stdin. This
  # view is a dashboard, so a missing password costs the remote probe and
  # nothing else; the terraform and aws probes still report, and the remote
  # rows read UNKNOWN, which is what they already mean for an unreachable host.
  # Production's password is never on stdin: the probe asks for it at the
  # terminal, or takes it from a calling run that hands it on.
  if (( ! SKIP_REMOTE )) && [[ -t 0 ]] && [[ "$TARGET" != production ]]; then
    echo "Skipping the remote probe: it needs the host sudo password on stdin."
    echo "  Re-run as: $(cred_redirect)bash scripts/bringup-status.sh --target $TARGET"
    echo "  Or pass --skip-remote to stop this notice."
    echo ""
    cr_unproved "the host rows: the remote probe was skipped for want of the sudo password on stdin"
    SKIP_REMOTE=1
  fi

  if (( ! SKIP_REMOTE )); then
    PROBES_RUN+="remote "
    umask 077
    TMP_ENV="$(mktemp /tmp/footbag-bringup-env.XXXXXX)"
    TMP_REPORT="$(mktemp /tmp/footbag-bringup-report.XXXXXX)"
    # shred, not rm: the fetched copy is the host's entire secret set.
    cleanup_local() { shred -u "${TMP_ENV:-}" "${TMP_REPORT:-}" 2>/dev/null || rm -f "${TMP_ENV:-}" "${TMP_REPORT:-}"; }
    cr_cleanup cleanup_local

    echo "Probing $SSH_ALIAS..."
    echo ""
    ENV_RAW=""
    REPORT_RAW=""
    # A host that does not confirm it is the target reports nothing: its rows
    # would describe the other environment under this one's name.
    if require_operator_stdin "scripts/bringup-status.sh --target $TARGET" \
         "$SSH_ALIAS" "$TARGET" \
       && require_host_is "$SSH_ALIAS" "$TARGET" "$HOST_ENV_PATH" \
       && host_env_fetch "$SSH_ALIAS" "$TMP_ENV" "$TMP_REPORT" "$HOST_ENV_PATH"; then
      ENV_RAW="$(cat "$TMP_ENV")"
      REPORT_RAW="$(cat "$TMP_REPORT")"
    else
      # Its own lines above say why. Recorded here, so a run whose host probe
      # failed cannot close as clean while every host row reads UNKNOWN.
      cr_warn "the remote probe of ${SSH_ALIAS} did not finish, so the host rows read UNKNOWN; its lines above say why"
    fi
    # Each block guards on its own payload, so a probe that came back empty
    # leaves its rows UNKNOWN and the rest of the view still renders.
    if [[ -n "$ENV_RAW" ]]; then
      P[ENV_FETCHED]=yes
      get_env() { grep -E "^$1=" <<< "$ENV_RAW" | tail -1 | cut -d= -f2- || true; }
      P[ENV_TRUST_PROXY]="$(get_env TRUST_PROXY)"
      [[ -n "$(get_env BACKUP_S3_BUCKET)" ]] && P[ENV_BACKUP_S3_BUCKET]=set
      P[ENV_PAYMENT_ADAPTER]="$(get_env PAYMENT_ADAPTER)"
      P[ENV_PAYMENTS_ARMED]="$(get_env PAYMENTS_ARMED)"
      P[ENV_EMAIL_SEND_ARMED]="$(get_env EMAIL_SEND_ARMED)"
      [[ -n "$(get_env STRIPE_WEBHOOK_SECRET)" ]] && P[ENV_WEBHOOK_SECRET]=set
      [[ -n "$(get_env STRIPE_WEBHOOK_SECRET_PREVIOUS)" ]] && P[ENV_WEBHOOK_SECRET_PREVIOUS]=set
    fi
    # Mode 0644 by design, so this needs no root and no password. It is what
    # the last rebuild deploy recorded, and the rebuild is the only deploy that
    # reseeds email wording.
    PROVENANCE_RAW=""
    if [[ -n "$ENV_RAW" ]]; then
      PROVENANCE_RAW="$(ssh -o BatchMode=yes "$SSH_ALIAS" "cat /srv/footbag/deployed-from" 2>/dev/null </dev/null || true)"
    fi
    if [[ -n "$PROVENANCE_RAW" ]]; then
      P[DEPLOYED_EMAIL_TEMPLATES]="$(grep -oE 'email_templates=[a-f0-9]+' <<< "$PROVENANCE_RAW" | tail -1 | cut -d= -f2 || true)"
    fi
    if [[ -n "$REPORT_RAW" ]]; then
      P[TIMER_ACTIVE]="$(awk 'NR==1' <<< "$REPORT_RAW")"
      P[CONTAINERS]="$(awk 'f{printf "%s%s", sep, $0; sep=", "} /^---$/{f=1}' <<< "$REPORT_RAW")"
      [[ -z "${P[CONTAINERS]}" ]] && P[CONTAINERS]="none running"
    fi
    # The bootstrap steps' own facts, from the host that just confirmed it is
    # the target. A host that did not confirm is not asked.
    if [[ -n "$ENV_RAW" ]]; then
      # The probe sends the pinned release to the host, which counts what is
      # left to install at it; without the pins loaded first that count is never
      # taken and the tools row reads pending on every healthy host.
      bh_manifest_pins
      bh_probe_host "$SSH_ALIAS"
      # The environment record's row is judged on the verifier, which holds every
      # value on the host against what the estate declares.
      bh_probe_host_env "$TARGET"
    fi
  fi

  # --- terraform probe ------------------------------------------------------
  if (( ! SKIP_TF )); then
    PROBES_RUN+="terraform "
    # terraform takes no profile of its own, so without an identity settled here
    # every probe below reports the estate as unreadable and the report reads as
    # a bring-up that has not happened.
    # shellcheck source=lib/aws-profile.sh
    source "${SCRIPT_DIR}/lib/aws-profile.sh"
    # A view, not a gate: an identity that cannot be settled marks the plan and
    # state rows UNKNOWN and says why, and every row that needs no AWS still
    # reads.
    TF_IDENTITY=yes
    if ! aws_profile_ensure; then
      TF_IDENTITY=no
      P[TF_WHY]="the AWS identity could not be settled, so no plan or state read ran"
      cr_warn "the AWS identity for the terraform probe could not be settled, so the Terraform rows read UNKNOWN; the lines above say why"
    fi
    # Anchored on this script, so a run started outside the repository root
    # still reads the trees rather than reporting every one as unknown.
    TF_ROOT="$SCRIPT_DIR/../terraform"
    if [[ -n "${BRINGUP_STATUS_TF_ROOT:-}" ]]; then
      TF_ROOT="$BRINGUP_STATUS_TF_ROOT"
      echo "SYNTHETIC: terraform root '${TF_ROOT}' -- this run proves nothing about the estate." >&2
    fi
    TF_DIR="$TF_ROOT/$TARGET"
    # The environment stands on the two account trees as well as its own: the
    # shared tree holds every tree's state, and staging's runtime trust names the
    # role the identity tree declares. A change committed to either and never
    # applied is pending work for this environment like any of its own.
    for tf_tree in "$TARGET" shared identity; do
      key=TF_PLAN
      [[ "$tf_tree" == shared ]] && key=TF_PLAN_SHARED
      [[ "$tf_tree" == identity ]] && key=TF_PLAN_IDENTITY
      [[ "$TF_IDENTITY" == yes ]] || continue
      [[ -d "$TF_ROOT/$tf_tree" ]] || continue
      set +e
      tf_out="$(terraform -chdir="$TF_ROOT/$tf_tree" plan -detailed-exitcode -input=false -lock=false -no-color 2>&1)"
      rc=$?
      set -e
      case "$rc" in
        0) P[$key]=insync ;;
        2) P[$key]=drift ;;
        *) P[$key]=unknown
           # The plan's own first error line, so the row names the cause.
           [[ -n "${P[TF_WHY]}" ]] || P[TF_WHY]="${tf_tree}: $(grep -m1 -E 'Error' <<< "$tf_out" || tail -n 1 <<< "$tf_out")" ;;
      esac
    done
    # Whether the shared tree switches GuardDuty on, so an absent detector can
    # be told apart: switched on, it is waiting on the shared apply; off, it is
    # waiting on the switch.
    if [[ -r "$TF_ROOT/shared/terraform.tfvars" ]]; then
      if grep -qE '^[[:space:]]*enable_guardduty[[:space:]]*=[[:space:]]*true[[:space:]]*$' "$TF_ROOT/shared/terraform.tfvars"; then
        P[GUARDDUTY_SWITCH]=on
      else
        P[GUARDDUTY_SWITCH]=off
      fi
    fi
    if [[ "$TF_IDENTITY" == yes && -d "$TF_DIR" ]]; then
      STATE_LIST="$(terraform -chdir="$TF_DIR" state list 2>/dev/null || true)"
      if [[ -n "$STATE_LIST" ]]; then
        grep -q 'aws_cloudwatch_metric_alarm\.db_backup_age' <<< "$STATE_LIST" \
          && P[TF_BACKUP_ALARM]=present || P[TF_BACKUP_ALARM]=absent
        grep -q 'aws_cloudwatch_metric_alarm\.cutover_zero_logins' <<< "$STATE_LIST" \
          && P[TF_CUTOVER_ALARM]=present || P[TF_CUTOVER_ALARM]=absent
        grep -q 'aws_sns_topic_subscription\.ses_feedback_feed' <<< "$STATE_LIST" \
          && P[TF_SES_SUBSCRIPTION]=present || P[TF_SES_SUBSCRIPTION]=absent
      fi
    fi
    # The alarm gates the environment's tree declares, each read from the values
    # file terraform applies. A gate that is on there is carried by every apply,
    # so the values file is the steady state; one still off is pending work. The
    # cutover login alarm is window-scoped and has its own row.
    if [[ -e "$TF_DIR/terraform.tfvars" ]]; then
      gates_off=""
      gates_seen=0
      for gate in $(cat "$TF_DIR"/*.tf | grep -oE '^variable "enable_[a-z_]*alarms?"' | cut -d'"' -f2 | sort -u); do
        [[ "$gate" == enable_cutover_login_alarm ]] && continue
        gates_seen=$((gates_seen + 1))
        value="$(grep -E "^[[:space:]]*${gate}[[:space:]]*=" "$TF_DIR/terraform.tfvars" | tail -n 1 \
          | sed -E 's/^[^=]*=[[:space:]]*"?([a-z]+)"?.*/\1/' || [[ $? == 1 ]])"
        [[ "$value" == "true" ]] || gates_off+="${gate} "
      done
      P[GATES_OFF]="${gates_off% }"
      [[ -n "${P[GATES_OFF]}" ]] || P[GATES_OFF]=none
      # Finding no gate at all is a failed read of the tree, never "all on".
      (( gates_seen > 0 )) || P[GATES_OFF]=no-gates
    fi
  fi

  # --- aws probe --------------------------------------------------------------
  if (( ! SKIP_AWS )); then
    if [[ -z "$AWS_PROFILE_ARG" ]]; then
      : # no profile supplied; the aws-backed rows stay unknown
    else
      PROBES_RUN+="aws "
      # The bootstrap rows' AWS-side facts: the pin, the identities a rebuilt
      # host takes over, the agent's metrics, the automatic snapshot and the
      # feeds flag. Each reads unknown or failed rather than aborting, so the
      # dashboard still renders.
      AWS_PROFILE="$AWS_PROFILE_ARG" bh_probe_pin "$TARGET"
      AWS_PROFILE="$AWS_PROFILE_ARG" bh_probe_aws "$TARGET"
      probe_param() {
        # Prints present|absent|unknown for an SSM parameter, never its value.
        local name="$1" err
        if err=$(aws ssm get-parameter --name "$name" --profile "$AWS_PROFILE_ARG" \
                   --query Parameter.Name --output text 2>&1 >/dev/null); then
          echo present
        elif grep -q ParameterNotFound <<< "$err"; then
          echo absent
        else
          echo unknown
        fi
      }
      # Production-live marker: a plain String parameter whose value is the
      # whole signal ("false" = pre-live, "true" = live).
      if [[ "$TARGET" == "production" ]]; then
        MARKER_VAL="$(aws ssm get-parameter --name "/footbag/production/app/production_live" \
          --query Parameter.Value --output text \
          --profile "$AWS_PROFILE_ARG" 2>/dev/null || true)"
        [[ -n "$MARKER_VAL" ]] && P[SSM_PRODUCTION_LIVE]="$MARKER_VAL"
      fi
      # The Stripe key needs decryption to distinguish the terraform TODO-
      # placeholder from a real key; only the prefix is inspected, the value
      # is never printed.
      STRIPE_VAL="$(aws ssm get-parameter --name "/footbag/$TARGET/secrets/stripe_secret_key" \
        --with-decryption --query Parameter.Value --output text \
        --profile "$AWS_PROFILE_ARG" 2>/dev/null || true)"
      if [[ -z "$STRIPE_VAL" ]]; then
        P[SSM_STRIPE_KEY]="$(probe_param "/footbag/$TARGET/secrets/stripe_secret_key")"
        [[ "${P[SSM_STRIPE_KEY]}" == "present" ]] && P[SSM_STRIPE_KEY]=unknown
      else
        # A test-mode key is not a live one: the Payments row reads DONE only
        # on "live", so a test key leaves it pending and says so. Activation
        # accepts a restricted (rk_) or a standard (sk_) key and refuses any
        # other shape, so anything else reads unrecognized: it was read, so it
        # is work to do, never an unread key.
        case "$STRIPE_VAL" in
          TODO-*)              P[SSM_STRIPE_KEY]=placeholder ;;
          sk_live_*|rk_live_*) P[SSM_STRIPE_KEY]=live ;;
          sk_test_*|rk_test_*) P[SSM_STRIPE_KEY]=test ;;
          *)                   P[SSM_STRIPE_KEY]=unrecognized ;;
        esac
      fi
      unset STRIPE_VAL

      # A token is good for a fixed time after it was written, so the date of
      # writing tells an expired one apart without decrypting it. A date that
      # cannot be read leaves the token present.
      P[SSM_BOOTSTRAP_TOKEN]="$(probe_param "/footbag/$TARGET/app/bootstrap/admin_token")"
      if [[ "${P[SSM_BOOTSTRAP_TOKEN]}" == present ]]; then
        TOKEN_WRITTEN="$(aws ssm get-parameter --name "/footbag/$TARGET/app/bootstrap/admin_token" \
          --query Parameter.LastModifiedDate --output text \
          --profile "$AWS_PROFILE_ARG" 2>/dev/null || true)"
        TOKEN_HOURS="$(grep -m1 -oE '^CLAIM_HOURS=[0-9]+' "$SCRIPT_DIR/admin-bootstrap-token.sh" | cut -d= -f2 || true)"
        # `date` reads an empty string as today, so the shape is checked first.
        if [[ "$TOKEN_WRITTEN" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T && -n "$TOKEN_HOURS" ]] \
           && TOKEN_WRITTEN_S="$(date -d "$TOKEN_WRITTEN" +%s 2>/dev/null)" \
           && (( TOKEN_WRITTEN_S + TOKEN_HOURS * 3600 <= $(date +%s) )); then
          P[SSM_BOOTSTRAP_TOKEN]=expired
        fi
      fi

      DATAPOINTS="$(aws cloudwatch get-metric-statistics \
        --namespace "Footbag/$TARGET" --metric-name BackupAgeMinutes \
        --start-time "$(date -u -d '30 minutes ago' +%Y-%m-%dT%H:%M:%SZ)" \
        --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --period 1800 --statistics SampleCount \
        --query 'length(Datapoints)' --output text \
        --profile "$AWS_PROFILE_ARG" 2>/dev/null || echo "")"
      if [[ "$DATAPOINTS" =~ ^[0-9]+$ ]]; then
        (( DATAPOINTS > 0 )) && P[CW_BACKUP_METRIC]=flowing || P[CW_BACKUP_METRIC]=missing
      fi

      # The container monitor's heartbeat, which the agent publishes in the
      # host's own namespace with no dimensions, once a minute.
      CW_NAMESPACE="CWAgent/${TARGET}"
      HEARTBEAT_ERR="$(mktemp "$(_cr_tmp)/heartbeat.XXXXXX")"
      HEARTBEATS="$(aws cloudwatch get-metric-statistics \
        --namespace "$CW_NAMESPACE" --metric-name container_monitor_heartbeat \
        --start-time "$(date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)" \
        --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --period 600 --statistics SampleCount \
        --query 'length(Datapoints)' --output text \
        --profile "$AWS_PROFILE_ARG" 2>"${HEARTBEAT_ERR}" || echo "")"
      if [[ "$HEARTBEATS" =~ ^[0-9]+$ ]]; then
        (( HEARTBEATS > 0 )) && P[CW_MONITOR_HEARTBEAT]=flowing || P[CW_MONITOR_HEARTBEAT]=missing
      else
        # A failed read is not a missing heartbeat: keep the tool's own words.
        HEARTBEAT_WHY="$(tail -n 1 "${HEARTBEAT_ERR}" 2>/dev/null)"
        HEARTBEAT_WHY="${HEARTBEAT_WHY:-the read returned ${HEARTBEATS:-nothing}}"
      fi

      # Alarm email subscriptions, judged by the script that recreates them, in
      # its read-only mode. Its findings decide this row and are not this run's
      # problems, so its report goes to a private file. A subscription confirmed
      # by a click carries an unsubscribe link that removes it, and one still
      # pending receives nothing.
      SUBS_REPORT="$(mktemp "$(_cr_tmp)/subs.XXXXXX")"
      SUBS_CMD="${SCRIPT_DIR}/reconfirm-alarm-subscriptions.sh"
      if [[ -n "${BRINGUP_STATUS_RECONFIRM_CMD:-}" ]]; then
        SUBS_CMD="$BRINGUP_STATUS_RECONFIRM_CMD"
        echo "SYNTHETIC: subscriptions read by '${SUBS_CMD}' -- this run proves nothing about the estate." >&2
      fi
      SUBS_RC=0
      SUBS_OUT="$(AWS_PROFILE="$AWS_PROFILE_ARG" FOOTBAG_CR_REPORT_TO="$SUBS_REPORT" \
        bash "$SUBS_CMD" --target "$TARGET" --status </dev/null 2>&1)" || SUBS_RC=$?
      # The script's status read exits 3 while a subscription is pending and 4
      # while one was confirmed by a click; both are complete reads. Anything
      # else keeps the script's own first error as the row's reason.
      if [[ "$SUBS_RC" =~ ^(0|3|4)$ ]] && grep -q 'read every email subscription' <<< "$SUBS_OUT"; then
        # Pending outranks clicked: a pending address gets no alarm mail at all.
        if grep -q 'is pending confirmation' <<< "$SUBS_OUT"; then
          P[SUBS_STATE]=pending
        elif grep -q 'was confirmed by a click' <<< "$SUBS_OUT"; then
          P[SUBS_STATE]=click
        else
          P[SUBS_STATE]=confirmed
        fi
        P[SUBS_DETAIL]="$(grep -oE '^WARNING: [^:]+: [^ ]+ (was confirmed by a click|is pending confirmation)' <<< "$SUBS_OUT" \
          | sed -E 's/^WARNING: //; s/ was confirmed by a click/ (clicked)/; s/ is pending confirmation/ (pending)/' \
          | paste -sd ';' - | sed 's/;/; /g' || [[ $? == 1 ]])"
      else
        P[SUBS_WHY]="$(grep -m1 $'^ERROR\t' "$SUBS_REPORT" | cut -f2- || [[ $? == 1 ]])"
        [[ -n "${P[SUBS_WHY]}" ]] || P[SUBS_WHY]="$(tail -n 1 <<< "$SUBS_OUT")"
        P[SUBS_WHY]="${P[SUBS_WHY]:-reconfirm-alarm-subscriptions.sh --status exited ${SUBS_RC}}"
      fi

      # GuardDuty, the account's threat detection, read in each region that
      # holds a detector: the account region, and us-west-2, where the
      # disaster-recovery buckets live. One account serves both environments,
      # so the row is production's.
      if [[ "$TARGET" == "production" ]]; then
        # A detector that exists can still be suspended, so its own status is
        # what is read. A read that fails keeps AWS's own words as the reason.
        GD_OFF=()
        GD_READ=1
        for gd_region in us-east-1 us-west-2; do
          GD_ID="" GD_STATUS="" gd_rc=0
          GD_ID="$(aws guardduty list-detectors --region "$gd_region" --profile "$AWS_PROFILE_ARG" \
            --query 'DetectorIds[0]' --output text 2>&1)" || gd_rc=$?
          if (( gd_rc != 0 )); then
            GD_READ=0; P[GD_WHY]="${gd_region}: $(tail -n 1 <<< "$GD_ID")"; break
          fi
          if [[ "$GD_ID" == "None" || -z "$GD_ID" ]]; then
            GD_OFF+=("$gd_region"); continue
          fi
          GD_STATUS="$(aws guardduty get-detector --region "$gd_region" --profile "$AWS_PROFILE_ARG" \
            --detector-id "$GD_ID" --query Status --output text 2>&1)" || gd_rc=$?
          if (( gd_rc != 0 )); then
            GD_READ=0; P[GD_WHY]="${gd_region}: $(tail -n 1 <<< "$GD_STATUS")"; break
          fi
          [[ "$GD_STATUS" == "ENABLED" ]] || GD_OFF+=("$gd_region")
        done
        if (( GD_READ )); then
          if (( ${#GD_OFF[@]} )); then
            P[GUARDDUTY]=off
            P[GUARDDUTY_OFF_IN]="${GD_OFF[*]}"
          else
            P[GUARDDUTY]=on
          fi
        fi
      fi

      # The environment's two keys, through the aliases the platform reaches
      # them by. A key scheduled for deletion is disabled at once, and every
      # secret or every sign-in stops with it.
      for kms_key in MAIN JWT; do
        kms_alias="alias/footbag-${TARGET}"
        [[ "$kms_key" == JWT ]] && kms_alias+="-jwt"
        if KMS_STATE="$(aws kms describe-key --key-id "$kms_alias" --profile "$AWS_PROFILE_ARG" \
             --query KeyMetadata.KeyState --output text 2>&1)" && [[ -n "$KMS_STATE" ]]; then
          P[KMS_$kms_key]="$KMS_STATE"
        else
          P[KMS_WHY]="${kms_alias}: $(tail -n 1 <<< "${KMS_STATE:-the read returned nothing}")"
        fi
      done

      # Origin hop: read from the live distribution by the same check that
      # refuses going live and a live Stripe key while the hop is plaintext.
      if [[ "$TARGET" == "production" ]]; then
        # shellcheck source=lib/origin-tls.sh
        source "$SCRIPT_DIR/lib/origin-tls.sh"
        ORIGIN_ERR="$(mktemp "$(_cr_tmp)/origin.XXXXXX")"
        if AWS_PROFILE="$AWS_PROFILE_ARG" origin_hop_encrypted "$SCRIPT_DIR/../terraform/$TARGET" "${AWS_REGION:-us-east-1}" 2>"$ORIGIN_ERR"; then
          P[ORIGIN_HOP]=encrypted
        elif [[ -n "$ORIGIN_TLS_POLICY" && "$ORIGIN_TLS_POLICY" != "None" ]]; then
          P[ORIGIN_HOP]="plaintext ($ORIGIN_TLS_POLICY)"
        else
          P[ORIGIN_WHY]="$(tail -n 1 "$ORIGIN_ERR")"
        fi
      fi
    fi
  fi
  PROBES_RUN="${PROBES_RUN:-none}"
fi

# The versions the tool-version list pins, which the tools and agent rows are
# judged against. Read after a probe file, which may not override them: the pin
# is the repository's, not a probe result.
bh_manifest_pins
# The step rows render production's commands with no redirect, so production
# names no file here either.
BH_CRED=""
[[ "$TARGET" != production ]] && BH_CRED="$(operator_cred_file)"

# -----------------------------------------------------------------------------
# Render the steps.
# -----------------------------------------------------------------------------
# Why an AWS-backed row was not read: the read's own words when it ran and
# failed, and the missing profile only when none was given, so the row never
# blames the profile for a read that had one. When a Terraform tree still plans
# changes, the row says the pending apply may be why, since an apply that has
# not run leaves out what it would create.
unread_cause() {
  local why="$1" cause
  if [[ -n "$why" ]]; then
    cause="could not be read: ${why}"
  elif [[ -z "$AWS_PROFILE_ARG" ]]; then
    cause="not read (pass --profile)"
  else
    cause="not read"
  fi
  if [[ "${P[TF_PLAN]} ${P[TF_PLAN_SHARED]} ${P[TF_PLAN_IDENTITY]}" == *drift* ]]; then
    cause+="; the pending Terraform apply (row 2) may be why"
  fi
  printf '%s' "$cause"
}

row() {
  printf " %s. %-24s %-8s %s\n" "$1" "$2" "$3" "$4"
}
next_cmd() {
  printf "      next: %s\n" "$1"
}

echo "== bring-up status: $TARGET (probes: ${PROBES_RUN% }) =="
echo ""

# 1. Host env file
if [[ "${P[ENV_FETCHED]}" != "yes" ]]; then
  row 1 "Host env file" UNKNOWN "could not read $HOST_ENV_PATH"
  next_cmd "$(cred_redirect)bash scripts/verify-host-env.sh --target $TARGET"
else
  EXPECTED_HOPS="$(expected_trust_proxy_note "$TARGET")"
  MISSING=""
  # The hop count comes from the committed host config and the bucket from the
  # parameter Terraform publishes; every deploy writes both, so a gap in either
  # is closed by the same step.
  [[ "${P[ENV_TRUST_PROXY]}" == "$(expected_trust_proxy "$TARGET")" ]] || MISSING+="TRUST_PROXY (integer hop count, $TARGET: $EXPECTED_HOPS) "
  [[ "${P[ENV_BACKUP_S3_BUCKET]}" == "set" ]] || MISSING+="BACKUP_S3_BUCKET "
  if [[ -z "$MISSING" ]]; then
    row 1 "Host env file" DONE "TRUST_PROXY=${P[ENV_TRUST_PROXY]}, BACKUP_S3_BUCKET set"
  else
    row 1 "Host env file" PENDING "missing/invalid: $MISSING"
    next_cmd "./deploy_to_aws.sh --target $TARGET (every deploy writes the committed host config and the Terraform-published values)"
  fi
fi

# 2. Terraform
# One row for the three trees the environment stands on, in apply order, so a
# pending change in an account tree reads as pending work rather than as done.
TF_PENDING=()
TF_UNREAD=()
for tf_tree in shared identity "$TARGET"; do
  key=TF_PLAN
  [[ "$tf_tree" == shared ]] && key=TF_PLAN_SHARED
  [[ "$tf_tree" == identity ]] && key=TF_PLAN_IDENTITY
  case "${P[$key]}" in
    insync) ;;
    drift) TF_PENDING+=("$tf_tree") ;;
    *) TF_UNREAD+=("$tf_tree") ;;
  esac
done
if (( ${#TF_PENDING[@]} > 0 )); then
  TF_DETAIL="pending changes in: ${TF_PENDING[*]}"
  (( ${#TF_UNREAD[@]} > 0 )) && TF_DETAIL+="; not read: ${TF_UNREAD[*]}"
  row 2 "Terraform" PENDING "$TF_DETAIL"
  next_cmd "bash scripts/terraform-apply-all.sh --target $TARGET   (review each plan; take any Console-created resource in with an import block, never delete it)"
elif (( ${#TF_UNREAD[@]} > 0 )); then
  row 2 "Terraform" UNKNOWN "plan not run or failed for: ${TF_UNREAD[*]}${P[TF_WHY]:+ (${P[TF_WHY]})}"
  next_cmd "terraform -chdir=terraform/${TF_UNREAD[0]} init, then re-run this report"
else
  row 2 "Terraform" DONE "plan reports no changes in shared, identity or $TARGET"
fi

# 3. Payments activation
ROTATION_NOTE=""
if [[ "${P[ENV_WEBHOOK_SECRET_PREVIOUS]}" == "set" ]]; then
  ROTATION_NOTE="; rotation window open (STRIPE_WEBHOOK_SECRET_PREVIOUS set), close it with activate-payments.sh --complete-webhook-rotation"
fi

# A deactivation resets the parameters before it removes the host's copy, so a
# run that stopped between the two leaves exactly this pair: parameters back to
# the placeholder, host still holding a live signing secret. Nothing converges
# it, because a placeholder means "no outgoing secret" and the deploy therefore
# leaves the host's value alone. A decline says so at the time; a crash or a
# dropped connection says nothing at all, which is why it is reported here.
ABANDONED_DEACTIVATION=""
if [[ "${P[SSM_STRIPE_KEY]}" == "placeholder" && "${P[ENV_WEBHOOK_SECRET]}" == "set" ]]; then
  ABANDONED_DEACTIVATION="; the host still holds STRIPE_WEBHOOK_SECRET while the key parameter reads placeholder, which is a deactivation that did not finish -- re-run activate-payments.sh --deactivate"
fi
if [[ "$TARGET" == "staging" ]]; then
  row 3 "Payments" N-A "staging runs the stub adapter permanently; the live payment SDK boots only on production"
elif [[ "${P[ENV_FETCHED]}" != "yes" ]]; then
  # The switch, the adapter and the signing secret are all the host's, so a host
  # that was not read shows neither armed nor unfinished.
  row 3 "Payments" UNKNOWN "the host's environment was not read; SSM key: ${P[SSM_STRIPE_KEY]}, production-live marker: ${P[SSM_PRODUCTION_LIVE]}"
elif [[ "${P[ENV_PAYMENTS_ARMED]}" == "dark" && "${P[ENV_PAYMENT_ADAPTER]}" != "live" ]]; then
  DARK_DETAIL="payments dark (stub adapter; fake checkout, no real money). SSM key: ${P[SSM_STRIPE_KEY]}, production-live marker: ${P[SSM_PRODUCTION_LIVE]}${ABANDONED_DEACTIVATION}"
  row 3 "Payments" N-A "$DARK_DETAIL"
  if [[ -n "$ABANDONED_DEACTIVATION" ]]; then
    next_cmd "$(cred_redirect)bash scripts/activate-payments.sh --target $TARGET --profile <profile> --deactivate   (finish the deactivation the host is stuck part-way through)"
  else
    next_cmd "scripts/arming.sh --target $TARGET --switch payments --state armed --profile <profile>   (arm payments when ready; the script owns the tfvars, apply and deploy in order)"
  fi
elif [[ "${P[SSM_STRIPE_KEY]}" == "live" && "${P[ENV_PAYMENT_ADAPTER]}" == "live" && "${P[ENV_WEBHOOK_SECRET]}" == "set" ]]; then
  row 3 "Payments" DONE "armed: SSM key live, PAYMENT_ADAPTER=live, webhook secret set; production-live marker: ${P[SSM_PRODUCTION_LIVE]}${ROTATION_NOTE}"
  [[ -n "$ROTATION_NOTE" ]] && next_cmd "$(cred_redirect)bash scripts/activate-payments.sh --target $TARGET --profile <profile> --complete-webhook-rotation   (close the open rotation window)"
else
  DETAIL="PAYMENTS_ARMED: ${P[ENV_PAYMENTS_ARMED]:-unset}, SSM key: ${P[SSM_STRIPE_KEY]}, PAYMENT_ADAPTER: ${P[ENV_PAYMENT_ADAPTER]:-unset}, webhook secret: ${P[ENV_WEBHOOK_SECRET]}, production-live marker: ${P[SSM_PRODUCTION_LIVE]}${ROTATION_NOTE}${ABANDONED_DEACTIVATION}"
  if [[ "${P[SSM_STRIPE_KEY]}" == "unknown" && "${P[ENV_PAYMENT_ADAPTER]}" == "live" && "${P[ENV_WEBHOOK_SECRET]}" == "set" ]]; then
    # Everything the host holds is in place and the key was not read.
    row 3 "Payments" UNKNOWN "$DETAIL"
  else
    row 3 "Payments" PENDING "$DETAIL"
    next_cmd "$(cred_redirect)bash scripts/activate-payments.sh --target $TARGET --profile <profile>   (at the payments-activation milestone, not before)"
  fi
fi

# 4. Backup pipeline. The timer produces the metric and the alarm watches it, so
# the first of the three not in place decides the row: one that was read is
# pending with the command that finishes it, one that was not read is unknown.
BACKUP_TIMER="${P[TIMER_ACTIVE]:-unknown}"
DETAIL="timer: ${BACKUP_TIMER}, metric: ${P[CW_BACKUP_METRIC]}, alarm: ${P[TF_BACKUP_ALARM]}"
BACKUP_NEXT=""
if [[ "$BACKUP_TIMER" != "active" ]]; then
  [[ "$BACKUP_TIMER" == "unknown" ]] \
    || BACKUP_NEXT="$(cred_redirect)bash scripts/install-backup-timer.sh --target $TARGET"
elif [[ "${P[CW_BACKUP_METRIC]}" != "flowing" ]]; then
  [[ "${P[CW_BACKUP_METRIC]}" == "unknown" ]] \
    || BACKUP_NEXT="wait for two timer runs; inspect: bash scripts/host-diagnostics.sh --target $TARGET journal footbag-backup.service 20"
elif [[ "${P[TF_BACKUP_ALARM]}" != "present" ]]; then
  [[ "${P[TF_BACKUP_ALARM]}" == "unknown" ]] \
    || BACKUP_NEXT="bash scripts/set-terraform-gate.sh --target $TARGET --gate enable_backup_alarm --state on"
else
  DETAIL=""
fi
if [[ -z "$DETAIL" ]]; then
  row 4 "Backup pipeline" DONE "timer active, BackupAgeMinutes flowing, staleness alarm armed"
elif [[ -z "$BACKUP_NEXT" ]]; then
  row 4 "Backup pipeline" UNKNOWN "$DETAIL"
else
  row 4 "Backup pipeline" PENDING "$DETAIL"
  next_cmd "$BACKUP_NEXT"
fi

# 5. SES feedback loop
case "${P[TF_SES_SUBSCRIPTION]}" in
  present)
    row 5 "SES feedback" DONE "queue subscribed to the feedback topic in terraform state (verify: bounce probe)"
    ;;
  absent)
    row 5 "SES feedback" PENDING "no queue subscribed to the feedback topic in terraform state"
    next_cmd "$(cred_redirect)bash scripts/activate-notification-feeds.sh --target $TARGET --state on   (creates and subscribes the queues and puts their addresses on the host), then prove it with scripts/verify-prod-email.sh --profile <profile> --read-profile footbag-operator --bounce-probe"
    ;;
  *)
    row 5 "SES feedback" UNKNOWN "terraform state unavailable"
    ;;
esac

# 6. First admin (production only; staging admins come from the dev bootstrap)
if [[ "$TARGET" != "production" ]]; then
  row 6 "First admin" N-A "staging admins come from the dev-bootstrap allowlist"
else
  # The host's own count of administrators who can sign in and act decides the
  # row; the token parameter only says whether a claim is waiting, because the
  # token deletes itself when claimed and so reads the same before provisioning
  # and after a claim.
  PROVISION_CMD="bash scripts/admin-bootstrap-token.sh --target production --profile <profile> provision   (then claim it at /admin/bootstrap-claim)"
  if [[ "${P[DB_ADMINS]}" =~ ^[1-9][0-9]*$ ]]; then
    row 6 "First admin" DONE "${P[DB_ADMINS]} administrator(s) on the host database can sign in and act"
  elif [[ "${P[SSM_BOOTSTRAP_TOKEN]}" == "present" ]]; then
    row 6 "First admin" PENDING "bootstrap token provisioned, awaiting claim at /admin/bootstrap-claim"
  elif [[ "${P[SSM_BOOTSTRAP_TOKEN]}" == "expired" ]]; then
    row 6 "First admin" PENDING "the bootstrap token expired unclaimed"
    next_cmd "bash scripts/admin-bootstrap-token.sh --target production --profile <profile> cleanup   (then provision again)"
  elif [[ "${P[DB_ADMINS]}" == "0" || "${P[DB_ADMINS]}" == "none" ]]; then
    row 6 "First admin" PENDING "no administrator on the host database can sign in, and no claim is waiting"
    next_cmd "$PROVISION_CMD"
  elif [[ "${P[SSM_BOOTSTRAP_TOKEN]}" == "absent" ]]; then
    row 6 "First admin" UNKNOWN "no bootstrap token waiting, and the host database's administrators were not counted"
    next_cmd "$(cred_redirect)bash scripts/bringup-status.sh --target production --profile <profile>   (the remote probe counts them)"
  else
    row 6 "First admin" UNKNOWN "neither the host database nor the token parameter was read (pass the credential and --profile)"
  fi
fi

# 7. Cutover login alarm (window-scoped: on for the cutover window, off after)
if [[ "$TARGET" != "production" ]]; then
  row 7 "Cutover login alarm" N-A "production-only alarm"
else
  case "${P[TF_CUTOVER_ALARM]}" in
    present)
      row 7 "Cutover login alarm" INFO "ON; disable after the cutover window"
      next_cmd "bash scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state off"
      ;;
    absent)
      row 7 "Cutover login alarm" INFO "OFF; correct outside the cutover window, which turns it on itself"
      ;;
    *)
      row 7 "Cutover login alarm" UNKNOWN "terraform state unavailable"
      ;;
  esac
fi

# 8. Deployed runtime. Every one of the four containers has to report healthy:
# a missing worker sends no mail and runs no scheduled job, a missing image
# service serves no media, and either leaves the front page looking fine. A
# container that is up but still starting or unhealthy is not yet serving.
if [[ "${P[CONTAINERS]}" == "unknown" ]]; then
  # Containers nobody read may be healthy, so no deploy is named for them.
  row 8 "Deployed runtime" UNKNOWN "container state not probed"
else
  RUNTIME_MISSING=""
  for svc in "${BH_CONTAINERS[@]}"; do
    svc_health="$(bh_container_health "$svc")"
    [[ "$svc_health" == Up*"(healthy)"* ]] || RUNTIME_MISSING+="${svc} (${svc_health}); "
  done
  if [[ -z "$RUNTIME_MISSING" && "${P[CW_MONITOR_HEARTBEAT]}" == "missing" ]]; then
    # Healthy containers nobody is watching: the deploy installs the monitor,
    # so a missing heartbeat means its readings are not reaching CloudWatch.
    row 8 "Deployed runtime" PENDING "containers healthy, but container_monitor_heartbeat is not arriving"
    next_cmd "bash scripts/host-diagnostics.sh --target $TARGET journal footbag-container-monitor.service 20   (then the next deploy re-applies the agent)"
  elif [[ -z "$RUNTIME_MISSING" && "${P[CW_MONITOR_HEARTBEAT]}" != "flowing" ]]; then
    # Healthy containers whose monitor was never read (no profile, or the read
    # failed): nothing shows the monitor is watching them, so this is not done.
    row 8 "Deployed runtime" UNKNOWN "containers healthy, but container_monitor_heartbeat was not read${HEARTBEAT_WHY:+ (${HEARTBEAT_WHY})}"
    next_cmd "$(cred_redirect)bash scripts/bringup-status.sh --target $TARGET --profile <profile>   (reads the heartbeat)"
  elif [[ -z "$RUNTIME_MISSING" ]]; then
    row 8 "Deployed runtime" DONE "${P[CONTAINERS]}; container monitor heartbeat: flowing"
  else
    row 8 "Deployed runtime" PENDING "not healthy: ${RUNTIME_MISSING%; }"
    next_cmd "./deploy_to_aws.sh --target $TARGET   (ships the local working tree)"
  fi
fi

# 9. Email wording. The rows a running environment renders from are seeded by
# the full-rebuild deploy only, so a sidecar edit reaches nothing that is
# deployed until one runs. This compares what that deploy recorded against the
# sidecars as they read now; it never reads the deployed database, so wording an
# administrator changed through the template editor is invisible here and stays
# the operator's business rather than being reported as drift.
LOCAL_EMAIL_TEMPLATES="$(email_template_digest "${SCRIPT_DIR}/../curated/email_templates" 2>/dev/null || echo "")"
if [[ -z "${P[DEPLOYED_EMAIL_TEMPLATES]}" ]]; then
  row 9 "Email wording" UNKNOWN "no seeded-template record on the host (predates the record, or the host was not probed)"
elif [[ -z "$LOCAL_EMAIL_TEMPLATES" ]]; then
  row 9 "Email wording" UNKNOWN "no sidecars found under curated/email_templates"
elif [[ "${P[DEPLOYED_EMAIL_TEMPLATES]}" == "$LOCAL_EMAIL_TEMPLATES" ]]; then
  row 9 "Email wording" DONE "seeded from the sidecars as they read now"
else
  row 9 "Email wording" PENDING "the host was seeded from different sidecar text; a code-only deploy will not change it"
  next_cmd "change the wording in the admin email-template editor, or reseed with a full-rebuild deploy"
fi

# 10. Origin TLS. Until the CloudFront-to-origin hop is https-only, going live
# and installing a live Stripe key are both refused by their scripts.
if [[ "$TARGET" != "production" ]]; then
  row 10 "Origin TLS" N-A "staging has no custom domain, so its hop stays plaintext by design"
else
  case "${P[ORIGIN_HOP]}" in
    encrypted)
      row 10 "Origin TLS" DONE "the distribution reaches its origin https-only"
      ;;
    plaintext*)
      row 10 "Origin TLS" PENDING "${P[ORIGIN_HOP]}; going live and a live Stripe key are refused until it is https-only"
      next_cmd "after the zone move: bash scripts/set-terraform-gate.sh --target production --gate enable_origin_record --state on, then < <credential file> bash scripts/provision-origin-tls.sh --target production, then bash scripts/set-terraform-gate.sh --target production --gate enable_origin_https --state on"
      ;;
    *)
      row 10 "Origin TLS" UNKNOWN "the distribution's origin protocol: $(unread_cause "${P[ORIGIN_WHY]}")"
      ;;
  esac
fi

# 11. Alarm gates. Each is turned on once by the script that owns it, after
# which every apply carries it, so the bootstrap names the command and never
# runs it: a gate armed before its metric arrives pages at once.
gate_cmd() {
  case "$1" in
    enable_cwagent_alarms) echo "bash scripts/arm-cwagent-alarms.sh --target $TARGET --profile <profile>" ;;
    enable_replication_alarm) echo "no script sets enable_replication_alarm yet; it is set with the snapshot replication change" ;;
    *) echo "bash scripts/set-terraform-gate.sh --target $TARGET --gate $1 --state on   (refuses until what the alarm reads is arriving)" ;;
  esac
}
case "${P[GATES_OFF]}" in
  none) row 11 "Alarm gates" DONE "every alarm gate the $TARGET tree declares is on in its values file" ;;
  unknown) row 11 "Alarm gates" UNKNOWN "the $TARGET values file was not read" ;;
  no-gates) row 11 "Alarm gates" UNKNOWN "no enable_*alarm or enable_*alarms variable was found in terraform/$TARGET, so no gate could be checked" ;;
  *)
    row 11 "Alarm gates" PENDING "off in the values file: ${P[GATES_OFF]}"
    for gate in ${P[GATES_OFF]}; do
      next_cmd "$(gate_cmd "$gate")"
    done
    ;;
esac

# 12. Alarm email subscriptions. Recreating one pauses alarm mail until its
# link is confirmed, so a recovery never does it unasked; the row names it.
case "${P[SUBS_STATE]}" in
  confirmed) row 12 "Alarm subscriptions" DONE "every email subscription on the $TARGET alarm topics is confirmed by its link" ;;
  click)
    # Confirmed and receiving alarm mail. Clicking the link is how the
    # operations mailbox confirms; an unsubscribe click in an alarm email to
    # that address would remove it, which this row then shows as missing.
    row 12 "Alarm subscriptions" DONE "confirmed (by clicking the email link): ${P[SUBS_DETAIL]}"
    ;;
  pending)
    row 12 "Alarm subscriptions" PENDING "awaiting confirmation: ${P[SUBS_DETAIL]}"
    next_cmd "click Confirm subscription in each AWS confirmation email to that address, or run bash scripts/confirm-alarm-subscription.sh --target $TARGET, which also sends fresh emails"
    ;;
  *) row 12 "Alarm subscriptions" UNKNOWN "$(unread_cause "${P[SUBS_WHY]}")" ;;
esac

# 13. Account threat detection, one per account, so production's row.
if [[ "$TARGET" != "production" ]]; then
  row 13 "GuardDuty" N-A "one account serves both environments; production's row reports it"
else
  case "${P[GUARDDUTY]}" in
    on) row 13 "GuardDuty" DONE "the account's detectors are enabled in us-east-1 and us-west-2" ;;
    off)
      row 13 "GuardDuty" PENDING "no enabled detector in ${P[GUARDDUTY_OFF_IN]:-the account}"
      # The next step depends on why: the shared tree switches the detector on
      # and has not been applied since, or the switch itself is off.
      case "${P[GUARDDUTY_SWITCH]}" in
        on) next_cmd "bash scripts/terraform-apply-all.sh --target production   (the shared tree declares the detector and switches it on; its apply creates it)" ;;
        off) next_cmd "bash scripts/apply-account-baseline.sh --enable-guardduty   (refuses until both environments' finding rules exist)" ;;
        *) next_cmd "bash scripts/verify-account-baseline.sh --profile <profile>   (says whether the detector waits on the switch or on the shared apply)" ;;
      esac
      ;;
    *) row 13 "GuardDuty" UNKNOWN "$(unread_cause "${P[GD_WHY]}")" ;;
  esac
fi

# 14. The environment's encryption keys: the application key and the session
# signing key. Either one disabled or scheduled for deletion stops the site, and
# the script named below cancels the deletion and re-enables it.
KMS_FIXABLE=""
KMS_OTHER=""
KMS_UNREAD=""
for kms_key in MAIN JWT; do
  kms_label="application key"
  [[ "$kms_key" == JWT ]] && kms_label="session signing key"
  case "${P[KMS_$kms_key]}" in
    Enabled) ;;
    PendingDeletion|Disabled) KMS_FIXABLE+="${kms_label} ${P[KMS_$kms_key]}; " ;;
    unknown|"") KMS_UNREAD+="${kms_label}; " ;;
    *) KMS_OTHER+="${kms_label} ${P[KMS_$kms_key]}; " ;;
  esac
done
if [[ -n "$KMS_FIXABLE" ]]; then
  row 14 "Encryption keys" PENDING "${KMS_FIXABLE%; }${KMS_OTHER:+; ${KMS_OTHER%; }}"
  next_cmd "bash scripts/kms-key-status.sh --target $TARGET --cancel-deletion   (cancels the deletion and re-enables, after APPLY)"
elif [[ -n "$KMS_OTHER" ]]; then
  row 14 "Encryption keys" PENDING "${KMS_OTHER%; }"
  next_cmd "bash scripts/kms-key-status.sh --target $TARGET"
elif [[ -n "$KMS_UNREAD" ]]; then
  row 14 "Encryption keys" UNKNOWN "${KMS_UNREAD%; }: $(unread_cause "${P[KMS_WHY]}")"
else
  row 14 "Encryption keys" DONE "the application key and the session signing key are Enabled"
fi

# 15. The origin certificate, as the hop serves it and as a fresh instance
# would restore it: present, days left, the renewal timer, and the Parameter
# Store copy holding the certificate on the host. Judged by the verdict the
# bootstrap's own origin TLS step skips on, so the two never disagree.
bh_verdict origintls
if [[ "$BH_STATE" == DONE ]]; then
  row 15 "Origin certificate" DONE "${P[ORIGIN_CERT_DAYS]:-unread} days left, renewal timer active, Parameter Store copy current"
else
  row 15 "Origin certificate" "$BH_STATE" "$BH_DETAIL"
  if [[ -n "$BH_NEXT" && "$BH_STATE" != "N-A" ]]; then
    next_cmd "$BH_NEXT"
  fi
fi

# 16 onward. The host bootstrap's steps, one row each, judged by the same
# verdicts scripts/bootstrap-host.sh skips on. Terraform, the origin
# certificate, the backup timer and the feeds have their rows above; the rest
# are here, so a host missing any bootstrap step shows it pending with the
# command that finishes it.
echo ""
echo "-- host bootstrap (bash scripts/bootstrap-host.sh --target $TARGET runs these in order) --"
BOOT_ROW=16
for step in pin account packages layout envrecord dbdir credentials cwagent deploy sshd swap operatorkeys snapshot; do
  bh_verdict "$step"
  row "$BOOT_ROW" "$BH_TITLE" "$BH_STATE" "$BH_DETAIL"
  if [[ -n "$BH_NEXT" && "$BH_STATE" != "DONE" && "$BH_STATE" != "N-A" ]]; then
    next_cmd "$BH_NEXT"
  fi
  BOOT_ROW=$(( BOOT_ROW + 1 ))
done

echo ""
# A status view: the rows above are its findings, each with the command that
# finishes it, so a pending row is not a failed run.
cr_proved "the rows above, from: ${PROBES_RUN:-no probe}"
cr_finish
