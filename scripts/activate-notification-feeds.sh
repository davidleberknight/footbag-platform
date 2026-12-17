#!/usr/bin/env bash
# activate-notification-feeds.sh
#
# Brings up the queues the worker reads bounce, complaint and alarm
# notifications from, on one environment, end to end and in the one order that
# is safe.
#
# WHAT A FEED IS, AND WHY THE ORDER MATTERS.
#
# Each feed is a topic the provider publishes to, a queue subscribed to it, and
# a worker that polls the queue. Turning it on is three separate actions that
# must all happen and must happen in order: the tfvars flag, `terraform apply`
# to create the queues, subscribe them and publish their URLs, and a deploy,
# which syncs those URLs onto the host so the running containers hold them and
# start polling.
#
# The order is load-bearing in one direction. A queue begins collecting the
# moment it is subscribed, so between the apply and the deploy notifications
# accumulate unread. Nothing is lost while that lasts: the queue holds them for
# two weeks and the worker drains them when it starts. But a half-finished
# activation is invisible from the outside, which is why this is one command
# rather than four remembered ones, and why the last step verifies rather than
# assuming.
#
# WHY THERE IS NO SECRET.
#
# Both feeds are read from a queue, and the queue read is authorized by the
# host's own runtime role, so there is no secret to generate, install, rotate or
# leak, and activation is the flag plus the four steps below.
#
# REVERSING IT.
#
# Set the flag back and apply: the queues, their dead-letter queues and their
# subscriptions are all counted on it, so they go together. Do that only with
# the deploy that stops the worker polling, or the host keeps reading a queue
# that is being deleted underneath it. `--state off` runs that direction.
#
# Steps (referenced by --from-step, so a failure part-way is resumable):
#   1  rewrite the flag in the environment tfvars
#   2  terraform apply (creates or removes the queues, their subscriptions and the
#      parameters that publish their URLs; on production it also sets the
#      interim sender's feedback forwarding off with the feeds and on without)
#   3  nothing of its own: the deploy in step 4 syncs the URLs. Kept as a number
#      so resuming with --from-step means what the runbooks say it means.
#   4  deploy (code-only), which syncs the URLs so the containers hold them and poll
#   5  verify the host and the live subscriptions, and on production the
#      interim sender's feedback forwarding
#
# Usage. On staging the sudo password is read from stdin, line 1; on production
# it is asked for once at the terminal and handed on to the host check.
#
# On staging, which file holds that password follows the account the alias
# connects as:
#
#   shared footbag account:  ~/AWS/AWS_OPERATOR.txt
#   your own named account:  ~/AWS/DEV_TESTER_HOST.txt  (staging only; none on production)
#
# A staging run started without the redirect names the one it needs.
#
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/activate-notification-feeds.sh --target staging --status
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/activate-notification-feeds.sh --target staging --state on
#   bash scripts/activate-notification-feeds.sh --target production --state on
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/activate-notification-feeds.sh --target staging --state off
#   scripts/activate-notification-feeds.sh --target production --state on --dry-run
#   ... --yes   accept every confirmation, where no terminal is attached
#               (staging only; production asks at the terminal every time)
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/activate-notification-feeds.sh --target staging --state on --from-step 3
#
# --status and --dry-run open no ssh session and need no credential file.
#
# Synthetic mode (CI tests only; operators never use this):
#   --tfvars <path> points the rewrite at a local file and stops after step 1,
#   printing the remaining steps instead of running terraform or a deploy.
set -euo pipefail

TARGET=""
STATE=""
MODE=""
DRY_RUN=0
FROM_STEP=1
TFVARS_OVERRIDE=""
AWS_PROFILE_ARG=""

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# One closing report for the whole run, the deploy's and the verification's
# problems included, with the exit status following from it. The library owns
# the exit and signal traps, so the temp files below are registered with it.
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# The shared firewall check step 4 runs before it hands off to the deploy. It
# reads live port state and sets a verdict, and step 4 refuses any verdict but
# covered, asking nothing: no answer an operator gives can stand in for the
# firewall's.
# shellcheck source=lib/egress-allowlist.sh
source "${REPO_ROOT}/scripts/lib/egress-allowlist.sh"
# Step 5's read of each live subscription, and the seam that stubs its aws.
# shellcheck source=lib/feed-subscriptions.sh
source "${REPO_ROOT}/scripts/lib/feed-subscriptions.sh"

TFVAR_NAME="enable_feed_queues"

# The deploy command and its flags live in one place so the preview printed in
# synthetic mode and the command actually run in step 4 cannot drift apart. The
# -k is load-bearing: it states a code-only deploy, so activating a feed can
# never become a database replace, whatever is answered. Without it a deploy
# onto a drifted schema refuses outright. With it, drift on staging still asks
# for a typed APPLY before shipping code onto the deployed database, and on
# production a database lacking what the release needs is refused, so step 4
# can stop there after the queues already exist; resume with --from-step 4.
DEPLOY_CMD="${FEEDS_DEPLOY_CMD:-$REPO_ROOT/deploy_to_aws.sh}"
DEPLOY_ARGS=(-k)

# Step 2's apply goes through scripts/terraform-apply.sh, which plans to a
# shredded file, shows the plan, asks for the one typed APPLY on production,
# applies that exact plan and refuses one that deletes or replaces the web
# instance. It runs as a direct child, never inside cr_run: it needs the
# terminal, and a plan can print values from state that cr_run would keep on
# disk. Its problems reach this run's closing report through the report file the
# library exports. FEEDS_TERRAFORM_APPLY exists only so a test can execute step 2
# against a recorder, and a run using it says so.
TERRAFORM_APPLY_CMD="${FEEDS_TERRAFORM_APPLY:-$REPO_ROOT/scripts/terraform-apply.sh}"
if [[ -n "${FEEDS_TERRAFORM_APPLY:-}" ]]; then
  echo "SYNTHETIC: terraform apply command='${TERRAFORM_APPLY_CMD}' -- not the real apply." >&2
fi
apply_feeds() {
  if ! bash "$TERRAFORM_APPLY_CMD" --target "$TARGET"; then
    cr_die "terraform apply failed. Resume with --from-step 2 once fixed."
  fi
}

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "$0"
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --state)
      MODE="set"
      STATE="${2:-}"
      shift 2 || { echo "ERROR: --state requires 'on' or 'off'" >&2; exit 2; }
      ;;
    --status)
      MODE="status"
      shift
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --from-step)
      FROM_STEP="${2:-}"
      shift 2 || { echo "ERROR: --from-step requires a step number" >&2; exit 2; }
      ;;
    --tfvars)
      TFVARS_OVERRIDE="${2:-}"
      shift 2 || { echo "ERROR: --tfvars requires a path" >&2; exit 2; }
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --yes)
      # Accepts every confirmation, matching the deploy wrapper's -y and the
      # pause scripts' --yes, so a staging run can go where no terminal is
      # attached. Refused for production below. Every diff is still printed.
      ASSUME_YES="yes"
      shift
      ;;
    --help|-h) usage 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

# No default target. Which environment a feed is brought up on is exactly the
# decision this script must not make for the operator.
require_target "$TARGET" staging production || exit 2

# Production asks at the terminal every time: the confirmation establishes that a
# person is present, which a flag cannot say.
if [[ "$ASSUME_YES" == "yes" && "$TARGET" == "production" ]]; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

if [[ -z "$MODE" ]]; then
  echo "ERROR: one of --status or --state on|off is required." >&2
  exit 2
fi

if [[ "$MODE" == "set" && "$STATE" != "on" && "$STATE" != "off" ]]; then
  echo "ERROR: --state takes 'on' or 'off' (got '$STATE')." >&2
  exit 2
fi

if [[ ! "$FROM_STEP" =~ ^[1-5]$ ]]; then
  echo "ERROR: --from-step takes a step number from 1 to 5 (got '$FROM_STEP')." >&2
  exit 2
fi

TF_DIR="$REPO_ROOT/terraform/$TARGET"
SSH_ALIAS="footbag-$TARGET"

# The values file carries operator CIDR ranges, so what matters is that git
# cannot pick it up. Some machines symlink it into a separate operations
# checkout; that is followed where it exists and never required.
resolve_tfvars() {
  local link resolved
  link="${TFVARS_OVERRIDE:-$TF_DIR/terraform.tfvars}"
  if [[ ! -e "$link" ]]; then
    echo "ERROR: $link does not exist. Create the environment's values file, or pass" >&2
    echo "       --tfvars with a path that does." >&2
    exit 1
  fi
  resolved="$(readlink -f "$link")"
  if [[ -z "$resolved" || ! -f "$resolved" ]]; then
    echo "ERROR: $link does not resolve to a file (dangling symlink)." >&2
    exit 1
  fi
  case "$resolved" in
    "$REPO_ROOT"/*)
      if ! git -C "$REPO_ROOT" check-ignore -q "$resolved" 2>/dev/null; then
        echo "ERROR: $resolved is inside this repository and git does not ignore it." >&2
        echo "       The values file carries operator CIDR ranges; writing it where git" >&2
        echo "       can pick it up is how those get committed." >&2
        exit 1
      fi
      ;;
  esac
  printf '%s' "$resolved"
}

# A file that declares no value is the "<absent>" state, so grep finding no line
# is an answer; grep failing to read the file is not, and stops the run.
read_tfvars_flag() {
  grep -E "^[[:space:]]*${TFVAR_NAME}[[:space:]]*=" "$1" | tail -1 \
    | sed -E 's/.*=[[:space:]]*([a-z]+).*/\1/' || [[ $? == 1 ]]
}

# The live side of the picture, so --status answers from the account rather than
# from the declared value alone. A declared flag whose queues do not exist is
# exactly the half-finished state this script is here to prevent. Sets
# LIVE_QUEUES rather than printing, so a failed read is listed in the closing
# report as a warning carrying the tool's own message; inside a command
# substitution the record would be lost with the subshell.
LIVE_QUEUES=""
read_live_queues() {
  local out
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    LIVE_QUEUES="(no --profile; not read)"
    return 0
  fi
  if out="$(aws sqs list-queues \
      --queue-name-prefix "footbag-${TARGET}" \
      --region "${AWS_REGION:-us-east-1}" \
      --profile "$AWS_PROFILE_ARG" \
      --query 'QueueUrls[?ends_with(@, `-feed`)]' --output text 2>&1)"; then
    LIVE_QUEUES="$out"
  else
    LIVE_QUEUES="<unreadable>"
    cr_warn "the live feed queues could not be listed: $(tail -n 1 <<<"$out")"
  fi
}

# Removes this run's temp files at exit, interrupt included. The saved plan is
# scripts/terraform-apply.sh's, shredded on its own trap.
TFVARS_TMP=""
feeds_cleanup() {
  if [[ -n "$TFVARS_TMP" && -e "$TFVARS_TMP" ]]; then
    rm -f -- "$TFVARS_TMP"
  fi
}
cr_cleanup feeds_cleanup

TFVARS_PATH="$(resolve_tfvars)"
CURRENT_FLAG="$(read_tfvars_flag "$TFVARS_PATH")"

WANTED_FLAG="true"
[[ "$STATE" == "off" ]] && WANTED_FLAG="false"

if [[ "$MODE" == "status" ]]; then
  echo "== notification feeds: $TARGET =="
  echo ""
  echo "tfvars ($TFVARS_PATH): $TFVAR_NAME = ${CURRENT_FLAG:-<absent>}"
  read_live_queues
  echo "live feed queues: ${LIVE_QUEUES}"
  echo ""
  echo "The host reads each queue's URL from the environment file; the worker"
  echo "polls whichever it holds. For the running host, and everything else in"
  echo "the bring-up sequence:"
  echo "  scripts/bringup-status.sh --target $TARGET${AWS_PROFILE_ARG:+ --profile $AWS_PROFILE_ARG}"
  cr_unproved "the host's view of the feeds: the status read asks the values file and the account only"
  cr_finish
fi

echo "== notification feeds: $TARGET -> $STATE =="
echo ""
echo "tfvars: $TFVARS_PATH"
echo "  $TFVAR_NAME currently reads: ${CURRENT_FLAG:-<absent>}"
echo ""

if (( DRY_RUN )); then
  echo "Would run, in order:"
  echo "  1. Rewrite $TFVAR_NAME = $WANTED_FLAG in $TFVARS_PATH (diff shown, confirmed)"
  echo "  2. scripts/terraform-apply.sh --target $TARGET"
  if [[ "$STATE" == "on" ]]; then
    echo "     creates each feed's queue, its dead-letter queue, the queue policy"
    echo "     admitting only its own topic, the subscription, the runtime role's"
    echo "     poll grant, and the alarms on dead-letter depth and unread age;"
    echo "     on production it also turns the interim sender's feedback"
    echo "     forwarding off, since the feed now carries bounces"
  else
    echo "     REMOVES those queues and their subscriptions. Anything still"
    echo "     waiting on a queue goes with it. On production it turns the"
    echo "     interim sender's feedback forwarding back on."
  fi
  echo "  3. (nothing: the deploy in step 4 syncs the queue URLs Terraform publishes)"
  echo "  4. ./deploy_to_aws.sh --target $TARGET   (code-only; never --all-data; syncs the URLs)"
  echo "  5. scripts/verify-host-env.sh --target $TARGET, and read back the live subscriptions"
  echo "     (and, on production, the interim sender's feedback forwarding)"
  echo ""
  if [[ "$STATE" == "on" ]]; then
    echo "Between step 2 and step 4 the queues collect notifications nothing is"
    echo "reading yet. None are lost: they wait, and the worker drains them when"
    echo "the deploy lands. Do not stop between those two steps."
  fi
  cr_unproved "anything: a dry run changes and checks nothing"
  cr_finish
fi

# Every confirmation below is read from /dev/tty, never from stdin. Stdin is the
# credential pipe: a prompt reading from it would swallow the next line of the
# operator's credential file and echo it back on a failed comparison.
SYNTHETIC=0
[[ -n "$TFVARS_OVERRIDE" ]] && SYNTHETIC=1

if (( ! SYNTHETIC )); then
  require_ssh_alias "$SSH_ALIAS" || exit 1
  require_operator_stdin "scripts/activate-notification-feeds.sh --target ${TARGET} --state ${STATE}" \
    "$SSH_ALIAS" "$TARGET" || exit 1
  # The apply and the queue read both reach the account, and terraform takes no
  # profile of its own, so the identity is settled and proved before step 1
  # rather than in the middle of the sequence.
  # shellcheck source=lib/aws-profile.sh
  source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

# ── Step 1: the declared value ───────────────────────────────────────────────
if (( FROM_STEP <= 1 )); then
  echo "-- step 1: tfvars --"
  if [[ "$CURRENT_FLAG" == "$WANTED_FLAG" ]]; then
    echo "  $TFVAR_NAME is already $WANTED_FLAG; leaving the file alone."
  else
    if ! grep -qE "^[[:space:]]*${TFVAR_NAME}[[:space:]]*=" "$TFVARS_PATH"; then
      # Appending is correct here rather than an error: this flag is new to an
      # environment the first time a feed is brought up on it, and demanding the
      # operator hand-add a line before the script will run reintroduces exactly
      # the manual step this exists to remove.
      #
      # It is still shown and still confirmed, like the rewrite below. The first
      # activation on an environment is precisely when an operator has least
      # idea what the file already says, and an unshown, unasked-for edit to a
      # values file is the one change here that survives an abort: the apply can
      # be declined, but the line stays written.
      echo ""
      echo "  + $TFVAR_NAME = $WANTED_FLAG    (appended; the file declares no value today)"
      echo ""
      if ! confirm_from_tty "Type APPLY to append this line to ${TFVARS_PATH}: " "APPLY"; then
        cr_die "Aborted: tfvars not changed."
      fi
      { cat "$TFVARS_PATH"; printf '\n%s = %s\n' "$TFVAR_NAME" "$WANTED_FLAG"; } \
        | tfvars_replace "$TFVARS_PATH"
      echo "  $TFVAR_NAME = $WANTED_FLAG appended."
    else
      TFVARS_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-feeds-tfvars.XXXXXX")"
      FLAG_VALUE="$WANTED_FLAG" VAR_NAME="$TFVAR_NAME" awk '
        BEGIN { pattern = "^[ \t]*" ENVIRON["VAR_NAME"] "[ \t]*=" }
        $0 ~ pattern && !done {
          match($0, pattern "[ \t]*")
          printf "%s%s\n", substr($0, 1, RLENGTH), ENVIRON["FLAG_VALUE"]
          done = 1
          next
        }
        { print }
      ' "$TFVARS_PATH" > "$TFVARS_TMP"

      echo ""
      # diff exits 1 when the files differ, which is the point of showing it;
      # only its exit 2, a file it could not read, stops the run.
      diff -u "$TFVARS_PATH" "$TFVARS_TMP" || [[ $? == 1 ]]
      echo ""
      if ! confirm_from_tty "Type APPLY to write this change to ${TFVARS_PATH}: " "APPLY"; then
        cr_die "Aborted: tfvars not changed."
      fi
      tfvars_replace "$TFVARS_PATH" < "$TFVARS_TMP"
      echo "  $TFVAR_NAME = $WANTED_FLAG written."
    fi
  fi
  echo ""
fi

if (( SYNTHETIC )); then
  echo "-- synthetic mode: stopping before terraform, host-env and deploy --"
  echo "Would next run:"
  echo "  scripts/terraform-apply.sh --target $TARGET"
  echo "  $DEPLOY_CMD --target $TARGET ${DEPLOY_ARGS[*]}   (syncs the queue URLs)"
  echo "  scripts/verify-host-env.sh --target $TARGET"
  # With an injected apply command, step 2's call runs against it, so its
  # arguments and a failure's stop are observable.
  if [[ -n "${FEEDS_TERRAFORM_APPLY:-}" ]] && (( FROM_STEP <= 2 )); then
    apply_feeds
  fi
  cr_unproved "the queues, the deploy and the host: synthetic mode stops after the values file"
  cr_finish
fi

# ── Step 2: create or remove the queues ──────────────────────────────────────
if (( FROM_STEP <= 2 )); then
  echo "-- step 2: terraform apply --"
  echo ""
  if [[ "$STATE" == "on" ]]; then
    echo "This creates each feed's queue and dead-letter queue, the policy that"
    echo "admits only its own topic, the subscription, the runtime role's poll"
    echo "grant, and the alarms on dead-letter depth and unread age. On"
    echo "production it also turns the interim sender's feedback forwarding off."
    echo ""
    echo "From this point the queues collect. Nothing reads them until step 4,"
    echo "and nothing is lost in between."
  else
    echo "This REMOVES the feed queues and their subscriptions. Anything still"
    echo "waiting on one is destroyed with it, so run --status first if you have"
    echo "any reason to think the worker has not kept up. On production it"
    echo "turns the interim sender's feedback forwarding back on, so bounces"
    echo "are mailed to the sender address again rather than lost."
  fi
  echo ""
  # scripts/terraform-apply.sh plans to a shredded file, shows the plan, takes
  # the one typed APPLY and applies that exact plan, so terraform is never asked
  # to prompt on a stdin that belongs to the credential file.
  apply_feeds
  echo ""
fi

# ── Step 3: nothing of its own ──────────────────────────────────────────────
# The apply in step 2 published the queue URLs as parameters, and the deploy in
# step 4 syncs them onto the host with every other published value.
if (( FROM_STEP <= 3 )); then
  echo "-- step 3: host env -- written by the deploy in step 4, which syncs the queue URLs"
  echo ""
fi

# ── Step 4: the deploy that starts the polling ───────────────────────────────
if (( FROM_STEP <= 4 )); then
  echo "-- step 4: deploy --"
  echo ""
  # SSH to the host is restricted to the operator source ranges the firewall
  # carries. A travelling workstation's address changes, and a rotation between
  # the apply and the deploy strands the deploy part-way through its remote half.
  #
  # Asked of the live firewall rather than of the values file. This script used to
  # ask the values file with an unanchored pattern, so 1.2.3.4 matched an entry
  # for 51.2.3.4/32 by substring and an uncovered address read as covered.
  #
  # A lookup that fails answers "unknown", never "covered", and unknown refuses
  # exactly as "uncovered" does: a typed answer is not a firewall read.
  egress_allowlist_check "$TARGET" "$SSH_ALIAS"
  printf '%s\n' "$EGRESS_DETAIL" | sed 's/^/  /'
  if [[ "$EGRESS_VERDICT" != "covered" ]]; then
    if [[ "$EGRESS_VERDICT" == "unknown" ]]; then
      echo "Refused before the deploy: whether this address is on the allow-list could not be read (the reason is above)." >&2
    else
      echo "Refused before the deploy: this address is not on the allow-list the live firewall holds." >&2
    fi
    echo "Put today's address on the allow-list with" >&2
    echo "  bash scripts/authorize-operator-address.sh --target ${TARGET} \\" >&2
    echo "    --address <your-cidr> --for '<your_account>; <where>'" >&2
    echo "which appends rather than replacing, applies, and proves it against" >&2
    echo "the live firewall. Then resume with --from-step 4." >&2
    exit 1
  fi
  echo "  Running a CODE-ONLY deploy. Expect 15-25 seconds of degraded service."
  echo ""
  # Run directly, not through cr_run: the deploy may ask on the terminal. Its own
  # problems reach this run's closing report through the library's nested mode.
  if ! "$DEPLOY_CMD" --target "$TARGET" "${DEPLOY_ARGS[@]}"; then
    cr_die "the deploy failed: the queues exist and are collecting but the host is not polling them yet. Resume with --from-step 4."
  fi
  echo ""
fi

# ── Step 5: prove it ─────────────────────────────────────────────────────────
echo "-- step 5: verify --"
echo ""
# The verification is the step that proves the outcome, so its failure is an
# error on this run, not a warning: the host env check exits non-zero only when
# a critical invariant fails, and a run that printed the feeds live over a
# failed check would be claiming what nothing showed. Its FAIL and WARN rows are
# read into the closing report either way.
# On production the password was typed once for this run, so the check is
# handed it marked, rather than asking at the terminal again; staging's check
# reads the line as it always has.
verify_host_env() {
  if [[ "$TARGET" == "production" ]]; then
    printf '%s\n' "$SUDO_PASS" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$REPO_ROOT/scripts/verify-host-env.sh" --target "$TARGET"
  else
    printf '%s\n' "$SUDO_PASS" | bash "$REPO_ROOT/scripts/verify-host-env.sh" --target "$TARGET"
  fi
}
VERIFIED=1
cr_run_marked --errors "$FOOTBAG_FAILURE_GRAMMAR" --warnings "$FOOTBAG_NOTICE_GRAMMAR" \
  "host env verification on ${TARGET}" -- verify_host_env || VERIFIED=0
echo ""

# The host holding the queue URLs says nothing about whether anything is
# delivered to those queues: a missing or unconfirmed subscription leaves the
# worker polling an empty queue, and a subscription that outlives --state off
# keeps the topic delivering to a queue being torn down. So each of the three
# subscriptions Terraform makes is read back from the account, through the
# identity proved before step 1: the SES feedback topic into the feedback
# queue, and the alarm topic in each region into the alarm queue. Turned on,
# each must be a confirmed subscriber; turned off, none may be.
#
# Topic names and regions are the ones Terraform gives them; the account is
# the proved caller's. Queue URLs come from the parameters the apply
# publishes, which exist only while the feeds are on, so a parameter the
# account reports not found is the answer "no queue", while any other failed
# read is an error carrying the tool's message.
FEED_HOME_REGION="us-east-1"
FEED_ALARM_BACKUP_REGION="us-west-2"

# read_feed_param <name>: sets FEED_PARAM_STATE to found, absent or unread,
# FEED_PARAM to the value when found and FEED_PARAM_WHY to the tool's last
# line when unread.
read_feed_param() {
  local out
  FEED_PARAM=""
  FEED_PARAM_WHY=""
  if out="$("$FEED_SUBS_AWS_BIN" ssm get-parameter --name "/footbag/${TARGET}/app/$1" \
        --query 'Parameter.Value' --output text --region "$FEED_HOME_REGION" 2>&1)"; then
    FEED_PARAM_STATE="found"
    FEED_PARAM="$out"
  elif grep -q 'ParameterNotFound' <<<"$out"; then
    FEED_PARAM_STATE="absent"
  else
    FEED_PARAM_STATE="unread"
    FEED_PARAM_WHY="$(tail -n 1 <<<"$out")"
  fi
}

# verify_feed_subscription <topic-arn> <queue-parameter> <topic-region>
verify_feed_subscription() {
  local topic="$1" param="$2" region="$3" got want="no"
  [[ "$STATE" == "on" ]] && want="yes"
  read_feed_param "$param"
  case "$FEED_PARAM_STATE" in
    unread)
      cr_error "the subscription of ${topic} could not be checked: /footbag/${TARGET}/app/${param} could not be read: ${FEED_PARAM_WHY}"
      VERIFIED=0
      return 0
      ;;
    absent)
      got="no"
      ;;
    found)
      feed_queue_subscribed "$topic" "$FEED_PARAM" "$region"
      if [[ "$FEED_SUB" == "unread" ]]; then
        cr_error "the subscriptions of ${topic} could not be read: ${FEED_SUB_WHY}"
        VERIFIED=0
        return 0
      fi
      got="$FEED_SUB"
      ;;
  esac
  if [[ "$got" != "$want" ]]; then
    if [[ "$want" == "yes" ]]; then
      cr_error "${topic} has no confirmed subscription from the queue in /footbag/${TARGET}/app/${param}: nothing it publishes reaches the worker"
    else
      cr_error "${topic} still delivers to the queue in /footbag/${TARGET}/app/${param} after the feeds were turned off"
    fi
    VERIFIED=0
    return 0
  fi
  if [[ "$want" == "yes" ]]; then
    cr_proved "${topic} delivers to the queue in /footbag/${TARGET}/app/${param} (a confirmed sqs subscription)"
  else
    cr_proved "${topic} delivers to no feed queue"
  fi
}

FEED_ACCOUNT="$(cut -d: -f5 <<<"${AWS_IDENTITY_ARN:-}")"
if [[ ! "$FEED_ACCOUNT" =~ ^[0-9]{12}$ ]]; then
  cr_error "the live subscriptions could not be checked: no account in the proved identity '${AWS_IDENTITY_ARN:-}'"
  VERIFIED=0
else
  read_feed_param "ses_feedback_topic_arn"
  if [[ "$FEED_PARAM_STATE" != "found" || ! "$FEED_PARAM" =~ ^arn:aws:sns: ]]; then
    cr_error "the SES feedback subscription could not be checked: /footbag/${TARGET}/app/ses_feedback_topic_arn did not read as a topic ARN${FEED_PARAM_WHY:+: ${FEED_PARAM_WHY}}"
    VERIFIED=0
  else
    verify_feed_subscription "$FEED_PARAM" "ses_feedback_queue_url" "$(cut -d: -f4 <<<"$FEED_PARAM")"
  fi
  verify_feed_subscription "arn:aws:sns:${FEED_HOME_REGION}:${FEED_ACCOUNT}:footbag-${TARGET}-alarms" \
    "alarm_queue_url" "$FEED_HOME_REGION"
  verify_feed_subscription "arn:aws:sns:${FEED_ALARM_BACKUP_REGION}:${FEED_ACCOUNT}:footbag-${TARGET}-alarms-usw2" \
    "alarm_queue_url" "$FEED_ALARM_BACKUP_REGION"
fi

# Production's interim sender mails every bounce and complaint to its own
# address unless feedback forwarding is off, and that address is read by
# nobody once the feed carries them. The apply sets forwarding from the feed
# flag, off while the feed is on and on while it is off, so the forwarded mail
# stays the only record of a bounce until the queue exists. Read back here, so
# an apply that left it wrong is this run's error rather than bounce mail
# arriving twice or nowhere. The address is the one the apply published. Once
# the sender has moved onto the domain identity that address has no identity
# of its own, and the domain's forwarding is held by Terraform and checked by
# the sender cutover, so there is nothing here to read. Staging declares no
# sender identity.
verify_sender_forwarding() {
  local want="true" out forwarding
  [[ "$STATE" == "on" ]] && want="false"
  read_feed_param "ses_sender_identity"
  if [[ "$FEED_PARAM_STATE" != "found" || "$FEED_PARAM" != *@* ]]; then
    cr_error "the sender's feedback forwarding could not be checked: /footbag/${TARGET}/app/ses_sender_identity did not read as an address${FEED_PARAM_WHY:+: ${FEED_PARAM_WHY}}"
    VERIFIED=0
    return 0
  fi
  if ! out="$("$FEED_SUBS_AWS_BIN" sesv2 get-email-identity --email-identity "$FEED_PARAM" \
        --region "$FEED_HOME_REGION" --output json 2>&1)"; then
    if grep -q 'NotFoundException' <<<"$out"; then
      cr_proved "${FEED_PARAM} has no identity of its own: the sender is on the domain identity, whose forwarding Terraform holds off"
      return 0
    fi
    cr_error "the feedback forwarding of ${FEED_PARAM} could not be read: $(tail -n 1 <<<"$out")"
    VERIFIED=0
    return 0
  fi
  # Not `// true`: jq's alternative operator also replaces false, which would
  # read forwarding switched off as switched on.
  if ! forwarding="$(jq -r 'if has("FeedbackForwardingStatus") then .FeedbackForwardingStatus else true end' <<<"$out" 2>&1)"; then
    cr_error "the feedback forwarding of ${FEED_PARAM} could not be read: SES answered with something that is not an identity: $(tail -n 1 <<<"$forwarding")"
    VERIFIED=0
    return 0
  fi
  if [[ "$forwarding" != "$want" ]]; then
    if [[ "$want" == "false" ]]; then
      cr_error "${FEED_PARAM} still forwards bounces and complaints by mail with the feed on: apply again with bash scripts/terraform-apply.sh --target ${TARGET}"
    else
      cr_error "${FEED_PARAM} does not forward bounces and complaints by mail with the feed off, so nothing records them: apply again with bash scripts/terraform-apply.sh --target ${TARGET}"
    fi
    VERIFIED=0
    return 0
  fi
  if [[ "$want" == "false" ]]; then
    cr_proved "${FEED_PARAM} no longer forwards bounces and complaints by mail; the feed carries them"
  else
    cr_proved "${FEED_PARAM} forwards bounces and complaints by mail, the only record of them while the feed is off"
  fi
}
if [[ "$TARGET" == "production" ]]; then
  verify_sender_forwarding
fi

if (( ! VERIFIED )); then
  cr_unproved "the feeds ${STATE} on ${TARGET}: the host env verification or a live subscription failed; resume with --from-step 5 once fixed"
  cr_finish
fi
cr_proved "the host env on ${TARGET} passed its critical checks after the feeds were turned ${STATE}"
if [[ "$STATE" == "on" ]]; then
  echo "Confirm above that the feed rows read green. The feeds are live from the"
  echo "moment the containers came up: a bounce or an alarm published now is"
  echo "polled within twenty seconds. Anything published between the apply and"
  echo "the deploy was waiting and has been drained."
else
  echo "The feed queues are gone. Alarms still reach the operator mailbox, which"
  echo "is a separate subscription and was not touched. Bounces and complaints"
  echo "are no longer recorded by the application until a feed is brought back"
  echo "up; on production the interim sender mails them to its own address."
fi
cr_finish
