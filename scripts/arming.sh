#!/usr/bin/env bash
# arming.sh
#
# Arms or disarms one of the environment's four arming switches, end to end and
# in the one order that is safe: payments, email, url_screening, reachability.
#
# Arming is three separate actions that must all happen and must happen in
# order: the tfvars flag, `terraform apply` to publish it as the SSM arming
# parameter, and a deploy, which is what derives the adapter on the host
# (armed -> live, dark -> stub). Typed from memory under pressure the sequence
# loses a step, and a half-applied arming state is invisible: the tfvars says
# one thing and the running host does another. That hazard is what this script
# exists for, and it is identical for all four switches, which is why none of
# them is armed by hand.
#
# The four fall into two groups that differ in what a wrong move costs and in
# what can be checked from here.
#
#   payments and email withhold a REAL-WORLD SIDE EFFECT when dark. Arming one
#     moves money or delivers mail, so each carries a provider-side
#     precondition, read here from the provider wherever it can be.
#
#   url_screening and reachability withhold a PROTECTION when dark, which is the
#     opposite polarity: dark is the exposed state, not the safe one. They are
#     also not inert below production, unlike the pair above: staging derives its
#     adapters from them too, so this script's messaging is target-aware for
#     these and a staging run is a real change rather than a rehearsal.
#
# Each switch carries its own precondition, and each must be settled FIRST.
#
#   payments, going dark: disable the Stripe webhook endpoint. Once the host is
#     dark it verifies signatures against the stub secret, so every live
#     delivery fails with 400. Stripe retries for days and eventually disables
#     the endpoint itself, and the deliveries that matter — the payout events —
#     arrive a week or two later into an endpoint Stripe has given up on.
#
#   email, going armed: two different hazards, and only one of them stops the
#     host.
#
#     What DOES stop the host: SES_FROM_IDENTITY missing from /srv/footbag/env.
#     It is required at boot under the live adapter and the compose file
#     interpolates it with no default, so arming without it crash-loops
#     production. A code-only deploy neither writes it nor checks it, and
#     verify-host-env.sh cannot warn you beforehand because its SES checks
#     self-neutralise while the host is still dark. Step 1 reads the host env
#     file itself and REFUSES when the line is missing or empty, rather than
#     asking an operator to go and look.
#
#     What does NOT stop the host: a missing bounce and complaint queue. Boot
#     deliberately does not require it, because a queue is created and subscribed
#     independently of a deploy. The cost is quieter and still serious: mail goes
#     out with nothing recording which addresses died. Step 1 reads that line
#     too and only reports it when it is missing; what refuses the arming is
#     the queue not being a confirmed subscriber of the feedback topic, read
#     from AWS below, because then no bounce would be recorded at all.
#
#     Whether the account is out of the SES sandbox is read from AWS when a
#     profile is given, and a sandboxed account is refused rather than reported:
#     an armed adapter there reaches only individually verified addresses while
#     the platform records every send as successful. The feedback queue's
#     subscription, the sender identity's verification, its domain's DKIM
#     status and its DMARC record are read too, with the same profile and a
#     public resolver. Nothing is attested: an item that reads unmet, or that
#     this run could not read, refuses the arming and leaves email dark. The
#     one exception is a missing DMARC record before mail day (SES holds no
#     bounce domain yet), when its absence is expected and only reported.
#
#     Both host reads need the host sudo password (see The host sudo password
#     below). Without it they self-skip, say so, and the arming is refused.
#
#   Disarming payments waits on the Stripe endpoint: the operator disables it in
#     the Dashboard, and the run reads from Stripe that it is disabled (the
#     endpoint script's --expect-disabled read) before anything local changes.
#
#   Arming payments reads the same endpoint the other way: the endpoint script's
#     plain --verify must find exactly one enabled, correct endpoint, so a host
#     is never armed behind the endpoint a disarm left disabled. It and the
#     Stripe credentials are read with --profile, so arming payments on
#     production without --profile is refused before anything is read or
#     changed, on every resume point.
#
#   url_screening, going armed: the Safe Browsing key must already be a real
#     value in this environment's Parameter Store. This is the one precondition
#     the script can settle itself rather than asking, so it does: it classifies
#     the parameter and REFUSES on a placeholder, an empty value or an
#     unreadable one. Arming without a usable key is not a partial success, it
#     is an outage — every URL-bearing form on the site fails closed, because a
#     screening lookup that cannot run is treated as a link that cannot be
#     cleared. A check that cannot be defeated by a distracted 'yes' is worth
#     more than a typed confirmation, so this switch gets the stronger gate.
#
#   url_screening, going dark: nothing breaks, which is exactly the hazard. The
#     site keeps working and silently stops screening member-submitted links
#     against Google's malware and phishing corpus. There is no alarm for it and
#     no page that looks different, so the only record is the parameter history
#     and this script's own confirmation.
#
#   reachability, either direction: no precondition. The probe needs no
#     credential and calls no third party's API. Dark means no outbound probe
#     and every submitted link reported reachable, so a link to a host that no
#     longer answers is accepted and published.
#
# This script is the FULL stop, not the first one to reach for. The fast stop is
# scripts/payments-pause.sh, which sets the platform's payments_paused runtime
# switch in seconds: new purchases and donations are refused immediately, while
# webhooks keep processing so money already in flight still settles and still
# grants what it paid for. Reach for that first.
#
# Disarming is what this script does, and it is the stop for when the provider
# integration itself is the problem: it swaps the live adapter out entirely. It
# takes a few minutes, it is a deploy, and going dark requires the Stripe
# webhook endpoint be disabled first. Know that before you need it.
#
# After launch a disarm also sets that pause, in the same run. A dark host runs
# the stub checkout, which records a purchase without taking money, so once the
# production-live marker (/footbag/production/app/production_live) reads
# exactly "true" an unpaused disarm would let any member grant themselves a tier
# for nothing. The pause goes through the same root-side body the pause lever
# uses, before the dark flag is published, and is read back; a pause that does
# not read back stops the run before the apply, so the flag never reads dark on
# a launched site that is not paused. A marker this run cannot read refuses the
# disarm before anything changes. A disarm that finds payments already dark in
# all three places still owes the pause: it reads the switch, and when the switch
# is not set it asks for APPLY, sets it and reads it back, deploying nothing.
# Re-arming never clears the pause: that is the lever's job, done deliberately.
# Before launch nothing here changes.
#
# Steps (referenced by --from-step, so a failure part-way is resumable):
#   1  the provider-side precondition for this switch and direction. Its reads
#      (the Stripe credentials and endpoint, the SES readiness items, the
#      screening key) run on every resume point; only its confirmations are
#      skipped by a resume past it
#   2  rewrite the arming flag in the environment tfvars
#   3  after launch, when disarming payments: set and read back the payments
#      pause first; then terraform apply
#   4  re-check this workstation's egress address, and deploy (code-only). A
#      post-launch payments disarm resumed here sets and reads back the pause
#      first, as step 3 would have
#   5  verify the running host and print what to expect afterwards. For
#      payments on production the status view's verdict decides the run: armed
#      must read armed with the live adapter, dark must read dark on the stub,
#      and anything else, or a status that cannot be read, fails the run
#
# Usage:
#   scripts/arming.sh --target production --status
#   scripts/arming.sh --target production --state dark
#   scripts/arming.sh --target production --state armed
#   scripts/arming.sh --target production --switch email --state armed
#   scripts/arming.sh --target production --switch url_screening --state armed
#   scripts/arming.sh --target staging    --switch reachability  --state dark
#   scripts/arming.sh --target production --state dark --dry-run
#   scripts/arming.sh --target production --state armed --from-step 3
#
# Do NOT redirect the operator credential file into this script. Its confirmations
# read standard input, so a redirect makes the credential the answer to a prompt
# and echoes it on the failed comparison. It refuses to run unless stdin, stdout
# and stderr are all terminals, for that reason.
#
# The host sudo password:
#   Nothing has to be set, and nothing may be. The steps that read the host need
#   the sudo password of the account the alias footbag-<target> connects as. On
#   staging it is read from the one file that permanently holds it, and the
#   alias's `User` line is the whole of the choice. Production's is never filed:
#   the run asks for it once at the terminal, the first time a host read needs
#   it, and hands it on to the status view at step 5. Without it, step 1 cannot
#   check the two SES values that live in the host env file and refuses to arm
#   email, and step 5's host-side rows come back UNKNOWN, which reads like a
#   verification that ran and found nothing rather than one that did not run.
#   Either way the reason is printed.
#
# Synthetic mode (CI tests only; operators never use this):
#   --tfvars <path> points the rewrite at a local file and stops after step 2,
#   printing the remaining steps instead of running terraform or a deploy.
#   With ARMING_DEPLOY_CMD set it also runs the post-launch pause and that
#   command in place of the deploy, and with ARMING_STATUS_CMD set it runs step
#   5 against that command in place of the status view. Without --profile it
#   does not read the go-live marker and treats the run as before launch.
set -euo pipefail

# No default target. Which environment an arming change lands on is exactly the
# decision this script must not make for the operator: defaulting it meant
# `--state dark` disarmed production having been told no environment at all.
TARGET=""
STATE=""
MODE=""
SWITCH="payments"
DRY_RUN=0
FROM_STEP=1
TFVARS_OVERRIDE=""
AWS_PROFILE_ARG=""

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# One closing report for the whole run, the pause half's problems included, with
# the exit status following from it. The library owns the exit and signal traps,
# so the temp-file sweep below is registered with it rather than set as a trap.
# shellcheck source=lib/closing-report.sh
source "${REPO_ROOT}/scripts/lib/closing-report.sh"

# Sourced for host_env_fetch and require_ssh_alias, which step 1 uses to read the
# two SES readiness values that live in the host env file rather than asking the
# operator to confirm them. Sourced before the flag loop, because the library
# assigns the accept-without-asking flag unconditionally and a caller parsing
# flags first would have its answer overwritten.
# shellcheck source=lib/host-env-remote.sh
source "${REPO_ROOT}/scripts/lib/host-env-remote.sh"
# The shared firewall check step 4 runs before it hands off to the deploy. It
# reads live port state and sets a verdict; it never prompts, because the answer
# here is read from stdin and the sibling script reads its own from the terminal
# device, and a library that asked would have to pick one.
# shellcheck source=lib/egress-allowlist.sh
source "${REPO_ROOT}/scripts/lib/egress-allowlist.sh"

# Every temp file this run creates, removed on any exit path. One handler for all
# of them, so a later step cannot stop an earlier step's file being cleaned up,
# and one of these files holds the host's entire secret set.
ARMING_TMPS=()
arming_cleanup() {
  local f
  for f in ${ARMING_TMPS[@]+"${ARMING_TMPS[@]}"}; do
    [[ -n "$f" && -e "$f" ]] || continue
    # Overwritten rather than unlinked: the host env copy carries the session
    # signing key and the worker channel secret, and an unlink leaves the blocks
    # readable. shred is best-effort on a journalling filesystem; the plain
    # removal stays as the fallback so the sweep cannot itself leave the file,
    # and a shred that failed is listed rather than silenced.
    if ! shred -u "$f"; then
      rm -f -- "$f"
      cr_warn "could not shred $f, which may hold host secrets; it was removed unshredded"
    fi
  done
}
cr_cleanup arming_cleanup

# The deploy command and its flags live in one place so the preview printed in
# synthetic mode and the command actually run in step 4 cannot drift apart. The
# flags are a safety property, not a convenience: see the note at the invocation.
# ARMING_DEPLOY_CMD exists only so a test can execute step 4 against a recorder
# and assert the real argument list; it is never set in operator use. It is NOT
# on its own a safety interlock: what stops a test reaching real infrastructure
# is synthetic mode, which --tfvars turns on and which returns before step 3.
# Setting ARMING_DEPLOY_CMD without --tfvars runs the real terraform apply and
# then hands the injected command a real deploy, so a test must always pass
# both.
DEPLOY_CMD="${ARMING_DEPLOY_CMD:-$REPO_ROOT/deploy_to_aws.sh}"
DEPLOY_ARGS=(-k)
if [[ -n "${ARMING_DEPLOY_CMD:-}" ]]; then
  # Announced, because it was not: a real run with this set applies for real and
  # then hands the injected command the deploy, which is precisely the
  # half-applied state this script exists to prevent, and it did so silently.
  echo "SYNTHETIC: deploy command='${DEPLOY_CMD}' -- not the real deploy." >&2
  echo "           Pass --tfvars as well, or this run applies for real." >&2
fi

# Step 3's apply goes through scripts/terraform-apply.sh, which shows the plan,
# asks for the one typed APPLY on production, applies that exact saved plan and
# refuses one that deletes or replaces the web instance. It runs as a direct
# child, never inside cr_run: it needs the terminal, and a plan can print values
# from state that cr_run would keep on disk. Its problems reach this run's
# closing report through the report file the library exports.
# ARMING_TERRAFORM_APPLY exists only so a test can execute step 3 against a
# recorder; with --tfvars it runs in synthetic mode before the injected deploy.
TERRAFORM_APPLY_CMD="${ARMING_TERRAFORM_APPLY:-$REPO_ROOT/scripts/terraform-apply.sh}"
if [[ -n "${ARMING_TERRAFORM_APPLY:-}" ]]; then
  echo "SYNTHETIC: terraform apply command='${TERRAFORM_APPLY_CMD}' -- not the real apply." >&2
fi
apply_switch() {
  if ! bash "$TERRAFORM_APPLY_CMD" --target "$TARGET"; then
    echo "ERROR: terraform apply failed. Resume with --from-step 3 once fixed." >&2
    exit 1
  fi
}

# The status view step 5 judges. ARMING_STATUS_CMD exists only so a test can
# hand step 5 a known host state; it is never set in operator use, and a run
# using it says so, because a verification against a stand-in proves nothing.
STATUS_CMD=(bash "$REPO_ROOT/scripts/bringup-status.sh")
if [[ -n "${ARMING_STATUS_CMD:-}" ]]; then
  STATUS_CMD=("$ARMING_STATUS_CMD")
  echo "SYNTHETIC: status command='${ARMING_STATUS_CMD}' -- not the real status view." >&2
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --state)
      MODE="set"
      STATE="${2:-}"
      shift 2 || { echo "ERROR: --state requires 'armed' or 'dark'" >&2; exit 2; }
      ;;
    --status)
      MODE="status"
      shift
      ;;
    --switch)
      SWITCH="${2:-}"
      shift 2 || { echo "ERROR: --switch requires 'payments', 'email', 'url_screening' or 'reachability'" >&2; exit 2; }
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

case "$TARGET" in
  staging|production) ;;
  '')
    echo "ERROR: --target is required ('staging' or 'production')" >&2
    exit 2
    ;;
  *)
    echo "ERROR: --target must be 'staging' or 'production' (got '$TARGET')" >&2
    exit 2
    ;;
esac

case "$SWITCH" in
  payments)
    TFVAR_NAME="payments_armed"
    SSM_SUFFIX="payments_armed"
    ADAPTER_LABEL="PAYMENT_ADAPTER"
    HOST_ARMED_VAR="PAYMENTS_ARMED"
    ;;
  email)
    TFVAR_NAME="email_send_armed"
    SSM_SUFFIX="email_send_armed"
    ADAPTER_LABEL="SES_ADAPTER"
    HOST_ARMED_VAR="EMAIL_SEND_ARMED"
    ;;
  url_screening)
    TFVAR_NAME="url_screening_armed"
    SSM_SUFFIX="url_screening_armed"
    ADAPTER_LABEL="SAFE_BROWSING_ADAPTER"
    HOST_ARMED_VAR="URL_SCREENING_ARMED"
    ;;
  reachability)
    TFVAR_NAME="reachability_armed"
    SSM_SUFFIX="reachability_armed"
    ADAPTER_LABEL="HTTP_REACHABILITY_ADAPTER"
    HOST_ARMED_VAR="REACHABILITY_ARMED"
    ;;
  *)
    echo "ERROR: --switch must be one of 'payments', 'email', 'url_screening'," >&2
    echo "       'reachability' (got '$SWITCH')" >&2
    exit 2
    ;;
esac

if [[ -z "$MODE" ]]; then
  echo "ERROR: one of --status or --state armed|dark is required." >&2
  exit 2
fi

if [[ "$MODE" == "set" && "$STATE" != "armed" && "$STATE" != "dark" ]]; then
  echo "ERROR: --state takes 'armed' or 'dark' (got '$STATE')." >&2
  exit 2
fi

if [[ ! "$FROM_STEP" =~ ^[1-5]$ ]]; then
  echo "ERROR: --from-step takes a step number from 1 to 5 (got '$FROM_STEP')." >&2
  exit 2
fi

# Arming production payments reads its preconditions, the Stripe credentials in
# Parameter Store and the webhook endpoint enabled in Stripe, and both reads need
# --profile. Without one nothing can be read, a typed promise is not a read, and
# step 5's verdict could never pass either, so the invocation is refused here,
# before anything is read or changed, whatever step it resumes from. Below
# production the switch is inert and needs neither.
if [[ "$MODE" == "set" && "$SWITCH" == "payments" && "$STATE" == "armed" \
      && "$TARGET" == "production" && -z "$AWS_PROFILE_ARG" ]]; then
  echo "ERROR: arming payments on production needs --profile. The Stripe credentials" >&2
  echo "       and the webhook endpoint are read before arming, never attested, and" >&2
  echo "       neither can be read without it. Nothing has been read or changed." >&2
  exit 2
fi

TF_DIR="$REPO_ROOT/terraform/$TARGET"
SSH_ALIAS="footbag-$TARGET"

# The values file carries operator CIDR ranges, so what matters is that git
# cannot pick it up. That is gitignore's job, not the file's location: `*.tfvars`
# is ignored, so the ordinary in-tree path is safe, and a path outside the tree
# is unreachable by git anyway.
#
# Some machines symlink these files into a separate operations checkout. That is
# a placement preference and is followed where it exists, never required: an
# operator holding only a local credential file must be able to arm an
# environment, and demanding a second repository to do it would stop them.
resolve_tfvars() {
  local link resolved
  link="${TFVARS_OVERRIDE:-$TF_DIR/terraform.tfvars}"
  if [[ ! -e "$link" ]]; then
    echo "ERROR: $link does not exist. Create the environment's values file, or pass" >&2
    echo "       --tfvars with a path that does." >&2
    exit 1
  fi
  # Resolved, not the link, and checked on both paths including the synthetic
  # one: a guard that a test cannot reach is a guard nobody has seen work.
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
        echo "       can pick it up is how those get committed. Point --tfvars at an" >&2
        echo "       ignored path (*.tfvars is ignored) or at one outside the tree." >&2
        exit 1
      fi
      ;;
  esac
  printf '%s' "$resolved"
}

# A file that declares no value is the "<absent>" state, so grep finding no line
# is an answer; grep failing to read the file is not, and stops the run.
read_tfvars_armed() {
  grep -E "^[[:space:]]*${TFVAR_NAME}[[:space:]]*=" "$1" | tail -1 \
    | sed -E 's/.*=[[:space:]]*"?([a-z]+)"?.*/\1/' || [[ $? == 1 ]]
}

# One AWS read with the tool's own error kept. Sets AWS_OUT to what it printed
# and AWS_ERR to the last line of its stderr. Returns 0 on success; 3 when the
# error carries the not-found code named first, the one failure that means the
# thing is absent (pass "" where absence is no answer); and 1 on any other
# failure, which is never "absent" and whose message the caller carries into its
# refusal. Run in this shell, never in a command substitution, so both values
# reach the caller. The error goes to a temp file rather than being merged with
# the output, because the output can be a secret.
AWS_OUT=""
AWS_ERR=""
aws_read() {
  local not_found="$1" errf rc=0
  shift
  errf="$(mktemp "${TMPDIR:-/tmp}/footbag-arming-aws.XXXXXX")"
  ARMING_TMPS+=("$errf")
  AWS_OUT="$(aws "$@" 2>"$errf")" || rc=$?
  AWS_ERR="$(tail -n 1 "$errf")"
  if (( rc == 0 )); then
    return 0
  fi
  [[ -n "$AWS_ERR" ]] || AWS_ERR="aws exited $rc with no message"
  if [[ -n "$not_found" ]] && grep -qF "($not_found)" "$errf"; then
    return 3
  fi
  return 1
}

# Sets SSM_ARMED rather than printing, so a failed read is listed in the closing
# report as a warning with the client's reason; inside a command substitution
# the record would be lost with the subshell.
SSM_ARMED=""
read_ssm_armed() {
  local out
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    SSM_ARMED="(no --profile; not read)"
    return 0
  fi
  if out="$(aws ssm get-parameter \
      --name "/footbag/$TARGET/app/$SSM_SUFFIX" \
      --query 'Parameter.Value' --output text \
      --profile "$AWS_PROFILE_ARG" 2>&1)"; then
    SSM_ARMED="$out"
  else
    SSM_ARMED="<unreadable>"
    cr_warn "/footbag/$TARGET/app/$SSM_SUFFIX could not be read: $(tail -n 1 <<<"$out")"
  fi
}

# Whether the account can send to an unverified recipient. In the sending
# sandbox it cannot, so an armed adapter delivers only to individually verified
# addresses and every other member is silently unreached. That is a precondition
# this workstation can settle, so it is read rather than asked. Anything other
# than a clean true or false leaves it unchecked, and an unchecked item refuses
# the arming, as an unread host value does. Sets SES_PRODUCTION_ACCESS_STATE,
# and SES_PRODUCTION_ACCESS_WHY to why it is unchecked, the tool's own error
# included when the read failed.
SES_PRODUCTION_ACCESS_WHY=""
read_ses_production_access() {
  SES_PRODUCTION_ACCESS_STATE="unchecked"
  SES_PRODUCTION_ACCESS_WHY=""
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    SES_PRODUCTION_ACCESS_WHY="no --profile"
    return 0
  fi
  if ! aws_read "" sesv2 get-account --query 'ProductionAccessEnabled' --output text \
      --profile "$AWS_PROFILE_ARG"; then
    SES_PRODUCTION_ACCESS_WHY="the account could not be read from SES: ${AWS_ERR}"
    return 0
  fi
  case "${AWS_OUT,,}" in
    true) SES_PRODUCTION_ACCESS_STATE="enabled" ;;
    false) SES_PRODUCTION_ACCESS_STATE="sandbox" ;;
    *) SES_PRODUCTION_ACCESS_WHY="SES answered '${AWS_OUT}' for production access" ;;
  esac
}

# read_ses_send_facts: reads what arming email needs beyond the host and the
# sandbox, so none of it is attested. Sets SES_FACTS_UNREAD to why the facts
# could not be read (empty when they were), and otherwise:
#   SES_SENDER        the sender identity the deploy syncs to the host
#   SES_SENDER_DOMAIN its domain
#   SES_QUEUE_SUBSCRIBED  yes | no: the feedback queue Terraform publishes is a
#                     confirmed subscriber of the feedback topic
#   SES_SENDER_VERIFIED   VerifiedForSendingStatus of the sender's own identity,
#                     or of its domain's when SES answers that the address has
#                     none: SES authorises an address at a verified domain
#                     through the domain. Any other failed read is unread.
#   SES_DKIM_STATUS   the domain identity's DKIM status
#   SES_DMARC_PRESENT yes | no: _dmarc.<domain> serves a DMARC record, read at
#                     a public resolver
#   SES_MAIL_DAY_DONE yes | no: SES holds a bounce domain for the domain. The
#                     mail-day apply configures it together with the domain's
#                     mail records, DMARC included, so until then DMARC's
#                     absence is expected
# Each from the account or public DNS, never from the operator. Without
# --profile nothing here can be read, and arming refuses rather than asking.
read_ses_send_facts() {
  SES_FACTS_UNREAD=""; SES_SENDER=""; SES_SENDER_DOMAIN=""; SES_QUEUE_SUBSCRIBED=""
  SES_SENDER_VERIFIED=""; SES_DKIM_STATUS=""; SES_DMARC_PRESENT=""; SES_MAIL_DAY_DONE=""
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    SES_FACTS_UNREAD="no --profile"
    return 0
  fi
  local prefix="/footbag/$TARGET/app" topic queue_url rc
  if ! aws_read "" ssm get-parameter --name "$prefix/ses_feedback_topic_arn" --query 'Parameter.Value' \
      --output text --profile "$AWS_PROFILE_ARG"; then
    SES_FACTS_UNREAD="the feedback topic could not be read from Parameter Store: ${AWS_ERR}"
    return 0
  fi
  topic="$AWS_OUT"
  if ! aws_read "" ssm get-parameter --name "$prefix/ses_sender_identity" --query 'Parameter.Value' \
      --output text --profile "$AWS_PROFILE_ARG"; then
    SES_FACTS_UNREAD="the sender identity could not be read from Parameter Store: ${AWS_ERR}"
    return 0
  fi
  SES_SENDER="$AWS_OUT"
  if [[ -z "$topic" || -z "$SES_SENDER" ]]; then
    SES_FACTS_UNREAD="the feedback topic or the sender identity reads empty in Parameter Store"
    return 0
  fi
  SES_SENDER_DOMAIN="${SES_SENDER##*@}"
  # The queue parameter exists only while the feeds are on, so the tool's own
  # not-found is an answer (no queue to subscribe). Any other failure is not.
  rc=0
  aws_read ParameterNotFound ssm get-parameter --name "$prefix/ses_feedback_queue_url" \
    --query 'Parameter.Value' --output text --profile "$AWS_PROFILE_ARG" || rc=$?
  case "$rc" in
    0) queue_url="$AWS_OUT" ;;
    3) queue_url="" ;;
    *)
      SES_FACTS_UNREAD="the feedback queue could not be read from Parameter Store: ${AWS_ERR}"
      return 0
      ;;
  esac
  # shellcheck source=lib/feed-subscriptions.sh
  source "${REPO_ROOT}/scripts/lib/feed-subscriptions.sh"
  feed_queue_subscribed "$topic" "$queue_url" "" --profile "$AWS_PROFILE_ARG"
  if [[ "$FEED_SUB" == "unread" ]]; then
    SES_FACTS_UNREAD="the feedback topic's subscriptions could not be read"
    return 0
  fi
  SES_QUEUE_SUBSCRIBED="$FEED_SUB"
  local mail_from
  # SES's own not-found for the address means it has no identity of its own and
  # sends through its domain's; any other failure is a read that did not happen.
  rc=0
  aws_read NotFoundException sesv2 get-email-identity --email-identity "$SES_SENDER" \
    --query 'VerifiedForSendingStatus' --output text --profile "$AWS_PROFILE_ARG" || rc=$?
  if (( rc == 3 )); then
    rc=0
    aws_read "" sesv2 get-email-identity --email-identity "$SES_SENDER_DOMAIN" \
      --query 'VerifiedForSendingStatus' --output text --profile "$AWS_PROFILE_ARG" || rc=$?
  fi
  if (( rc != 0 )); then
    SES_FACTS_UNREAD="the sender identity could not be read from SES: ${AWS_ERR}"
    return 0
  fi
  SES_SENDER_VERIFIED="$AWS_OUT"
  if ! aws_read "" sesv2 get-email-identity --email-identity "$SES_SENDER_DOMAIN" \
      --query 'DkimAttributes.Status' --output text --profile "$AWS_PROFILE_ARG"; then
    SES_FACTS_UNREAD="the sender's domain could not be read from SES: ${AWS_ERR}"
    return 0
  fi
  SES_DKIM_STATUS="$AWS_OUT"
  if ! aws_read "" sesv2 get-email-identity --email-identity "$SES_SENDER_DOMAIN" \
      --query 'MailFromAttributes.MailFromDomain' --output text --profile "$AWS_PROFILE_ARG"; then
    SES_FACTS_UNREAD="the sender's domain could not be read from SES: ${AWS_ERR}"
    return 0
  fi
  mail_from="$AWS_OUT"
  # "None" is what the CLI prints for a field SES does not hold.
  SES_MAIL_DAY_DONE="yes"
  [[ -z "$mail_from" || "$mail_from" == None ]] && SES_MAIL_DAY_DONE="no"
  local dmarc
  # dig reports a failed lookup on stdout as well as stderr, so both are kept
  # and the last line names the cause; a DMARC record is found by its tag, so
  # anything else dig prints on a good lookup does not disturb the reading.
  if ! dmarc="$(dig +short TXT "_dmarc.${SES_SENDER_DOMAIN}" @8.8.8.8 2>&1)"; then
    SES_FACTS_UNREAD="_dmarc.${SES_SENDER_DOMAIN} could not be read at 8.8.8.8: ${dmarc##*$'\n'}"
    return 0
  fi
  SES_DMARC_PRESENT="no"
  grep -q 'v=DMARC1' <<<"$dmarc" && SES_DMARC_PRESENT="yes"
  return 0
}

TFVARS_PATH="$(resolve_tfvars)"
CURRENT_TFVARS="$(read_tfvars_armed "$TFVARS_PATH")"

if [[ "$MODE" == "status" ]]; then
  echo "== $SWITCH arming: $TARGET =="
  echo ""
  echo "tfvars ($TFVARS_PATH): $TFVAR_NAME = ${CURRENT_TFVARS:-<absent>}"
  read_ssm_armed
  echo "SSM  (/footbag/$TARGET/app/$SSM_SUFFIX): ${SSM_ARMED}"
  echo ""
  echo "The host's $ADAPTER_LABEL is derived from the SSM value at deploy time."
  echo "For the running host, and everything else in the bring-up sequence:"
  echo "  scripts/bringup-status.sh --target $TARGET${AWS_PROFILE_ARG:+ --profile $AWS_PROFILE_ARG}"
  cr_unproved "the host's view of the switch: the status read asks the values file and the account only"
  cr_finish
fi

WEBHOOK_PATH="/payments/webhook"

# Which direction of which switch has a provider-side precondition, and what it
# is. Payments needs one on the way down, email on the way up. What the script
# can settle from here it settles; the rest is stated and confirmed.
PRECONDITION=""
if [[ "$SWITCH" == "payments" && "$STATE" == "dark" ]]; then
  PRECONDITION="stripe-endpoint"
elif [[ "$SWITCH" == "payments" && "$STATE" == "armed" ]]; then
  PRECONDITION="payments-readiness"
elif [[ "$SWITCH" == "email" && "$STATE" == "armed" ]]; then
  PRECONDITION="ses-readiness"
elif [[ "$SWITCH" == "email" && "$STATE" == "dark" ]]; then
  PRECONDITION="outbox-drained"
elif [[ "$SWITCH" == "url_screening" && "$STATE" == "armed" ]]; then
  # The only precondition in this list the script settles rather than asks.
  PRECONDITION="screening-key"
elif [[ "$SWITCH" == "url_screening" && "$STATE" == "dark" ]]; then
  PRECONDITION="screening-exposure"
fi
# The two side-effect switches are inert below production: the stub adapters
# apply there whatever the switch says, so no provider-side precondition exists
# to settle or attest to, and asking would have the operator attest to a step
# that cannot happen.
if [[ "$TARGET" != "production" && ( "$SWITCH" == "payments" || "$SWITCH" == "email" ) ]]; then
  PRECONDITION="inert"
fi
# reachability has no precondition in either direction: no credential, no third
# party, and nothing that has to be settled elsewhere first. Its consequence is
# still stated at step 5, because "no probe" is not the same as "no change".

# The two SES readiness items that are lines in the host env file rather than
# facts about the provider. A precondition an operator is asked to check is one
# that gets skipped under pressure, and one of these takes production down rather
# than degrading it, so both are read here.
#
# The sudo password cannot arrive on stdin: this script's confirmations read stdin
# and it refuses to run unless stdin is a terminal, so a redirected credential file
# would be consumed as an answer to a prompt. Staging's is taken from the first
# line of the credential file instead, which is a file read and puts nothing in
# any process's argument list. Production's is never filed: it is asked for once
# at the terminal, the first time a host read needs it, and every later read in
# the run reuses it. That is the same password step 5 hands to the status view.
#
# Every failure here leaves the state "unchecked" and says why, so a run that
# cannot reach the host refuses email arming rather than reporting a value
# absent that it never looked for.
HOST_SES_IDENTITY_STATE="unchecked"
HOST_SES_QUEUE_STATE="unchecked"
SES_PRODUCTION_ACCESS_STATE="unchecked"

# Which file that is, is not this script's to decide and not the operator's to
# set. It follows the account the ssh alias connects as, by the shared rule, so
# the one `User` line in ~/.ssh/config switches identity and the credential
# follows it. Nothing here falls back to the other pair: running a named
# operator's work under the shared account's password is the failure this
# prevents, and it would leave nothing behind saying which identity was meant.
#
# Selecting the file does not itself refuse: a credential this run cannot use
# leaves ARMING_CRED_WHY holding the reason, and the caller says it and refuses
# the step that needed the host read.
ARMING_CRED_FILE=""
ARMING_CRED_WHY=""
arming_select_credential() {
  ARMING_CRED_FILE=""
  ARMING_CRED_WHY=""
  if ! operator_credential_select "footbag-${TARGET}" "$TARGET" 2>/dev/null; then
    ARMING_CRED_WHY="no credential file could be chosen for the account footbag-${TARGET} connects as: it could not be read, or it is a named account on production, where none exists"
    return 1
  fi
  if [[ ! -r "$OPERATOR_CREDENTIAL_FILE" ]]; then
    ARMING_CRED_WHY="${OPERATOR_CREDENTIAL_DISPLAY} is missing or unreadable, and it is the only file this run will read: '${OPERATOR_CREDENTIAL_ACCOUNT}' is the account footbag-${TARGET} connects as"
    return 1
  fi
  if ! operator_credential_mode_ok "$OPERATOR_CREDENTIAL_FILE" 2>/dev/null; then
    ARMING_CRED_WHY="${OPERATOR_CREDENTIAL_DISPLAY} is not mode 600 or 400; rotate the password and write the new one under 'umask 077'"
    return 1
  fi
  ARMING_CRED_FILE="$OPERATOR_CREDENTIAL_FILE"
  return 0
}

# The host sudo password, into ARMING_PASS, at most once per run. Production's is
# typed at the terminal (operator_password_acquire, which prints its own prompt
# and refusals); staging's is the first line of the file the account rule
# chooses. A failure is remembered, with its reason in ARMING_CRED_WHY, so a run
# that could not get the password asks once and then says why at each read
# rather than prompting again. Called directly, never in $( ), so what it sets
# survives.
ARMING_PASS=""
ARMING_PASS_TRIED=0
arming_host_password() {
  [[ -n "$ARMING_PASS" ]] && return 0
  (( ARMING_PASS_TRIED )) && return 1
  ARMING_PASS_TRIED=1
  if [[ "$TARGET" == production ]]; then
    if ! operator_credential_select "footbag-${TARGET}" "$TARGET" 2>/dev/null; then
      ARMING_CRED_WHY="no host sudo password can be asked for: the account footbag-${TARGET} connects as could not be read, or it is a named account on production, where production is reached only as the shared account"
      return 1
    fi
    if ! operator_password_acquire "footbag-${TARGET}"; then
      ARMING_CRED_WHY="the production host sudo password was not given at the terminal"
      return 1
    fi
    ARMING_PASS="$SUDO_PASS"
    return 0
  fi
  arming_select_credential || return 1
  IFS= read -r ARMING_PASS < "$ARMING_CRED_FILE" || true
  if [[ -z "$ARMING_PASS" ]]; then
    ARMING_CRED_WHY="the first line of ${OPERATOR_CREDENTIAL_DISPLAY}, where the host sudo password was expected, is empty"
    return 1
  fi
  return 0
}

# Reads this switch's arming value off the host, for the already-there check
# above, into HOST_ARMED_VALUE. Every failure to read sets the same sentinel
# rather than a guess: the caller treats anything but the exact state as "not
# agreement", so a host that could not be reached can never be mistaken for a
# host that agrees. Quiet by design, because it runs before the script has
# announced anything, and the caller prints what it found.
#
# It sets a variable rather than printing, and is called directly, never inside
# $( ): the copy of the host env file it fetches holds the host's secrets and is
# registered in ARMING_TMPS for the exit sweep, and a registration made in a
# command substitution's subshell never reaches the shell that runs the sweep.
HOST_ARMED_VALUE=""
read_host_armed_value() {
  local alias="footbag-$TARGET" env_local="" pass="" value=""
  HOST_ARMED_VALUE=""

  arming_host_password || { HOST_ARMED_VALUE="(not read: no host sudo password)"; return 0; }
  pass="$ARMING_PASS"
  require_ssh_alias "$alias" >/dev/null 2>&1 || { HOST_ARMED_VALUE="(not read: no ssh alias)"; return 0; }
  # A plain assignment, never a prefix on the call: a prefix assignment on a
  # function is exported to every process that function starts.
  SUDO_PASS="$pass"; export -n SUDO_PASS
  require_host_is "$alias" "$TARGET" >/dev/null 2>&1 \
    || { HOST_ARMED_VALUE="(not read: the host did not confirm it is $TARGET)"; return 0; }

  env_local="$(mktemp "${TMPDIR:-/tmp}/footbag-arming-env.XXXXXX")"
  chmod 600 "$env_local"
  ARMING_TMPS+=("$env_local")
  host_env_fetch "$alias" "$env_local" >/dev/null 2>&1 \
    || { HOST_ARMED_VALUE="(not read: host env fetch failed)"; return 0; }

  # `|| [[ $? -eq 1 ]]`, not `|| true`: grep exits 1 when the key is simply absent,
  # which is a real answer here, and 2 on a read error, which is not an answer at
  # all and must not read as one.
  value="$(grep -E "^${HOST_ARMED_VAR}=" "$env_local" | tail -1 | cut -d= -f2-)" \
    || [[ $? -eq 1 ]] \
    || { HOST_ARMED_VALUE="(not read: the fetched host env file could not be read)"; return 0; }
  [[ -n "$value" ]] || { HOST_ARMED_VALUE="(not read: $HOST_ARMED_VAR absent from the host env file)"; return 0; }
  HOST_ARMED_VALUE="$value"
}

read_host_ses_values() {
  local alias="footbag-$TARGET" env_local=""

  if ! arming_host_password; then
    echo "  Host env file NOT read: ${ARMING_CRED_WHY}, so the two values below"
    echo "  marked (host) go unread and email arming is refused."
    return 0
  fi
  SUDO_PASS="$ARMING_PASS"

  require_ssh_alias "$alias" || return 0
  if ! require_host_is "$alias" "$TARGET"; then
    echo "  Host env file NOT read: the host did not confirm it is $TARGET, so the two"
    echo "  values below marked (host) go unread and email arming is refused."
    return 0
  fi

  env_local="$(mktemp "${TMPDIR:-/tmp}/footbag-arming-env.XXXXXX")"
  chmod 600 "$env_local"
  ARMING_TMPS+=("$env_local")

  echo "  Reading /srv/footbag/env from $alias to check the two host values."
  host_env_fetch "$alias" "$env_local" || return 0

  # Present means present AND non-empty: the live adapter requires a value at
  # boot, and a bare `SES_FROM_IDENTITY=` satisfies a grep for the key while
  # crash-looping the host exactly as an absent line would.
  if grep -qE '^SES_FROM_IDENTITY=.+' "$env_local"; then
    HOST_SES_IDENTITY_STATE="present"
  else
    HOST_SES_IDENTITY_STATE="absent"
  fi
  if grep -qE '^SES_FEEDBACK_QUEUE_URL=.+' "$env_local"; then
    HOST_SES_QUEUE_STATE="present"
  else
    HOST_SES_QUEUE_STATE="absent"
  fi
  return 0
}

# Reads a secret parameter's value only to classify it, setting CLASSIFIED to
# set (present and real), placeholder (still the bootstrap value), absent
# (Parameter Store's own not-found) or unreadable (any other failure), and
# CLASSIFY_WHY to the tool's own error for an unreadable one. The value itself
# is never printed.
CLASSIFIED=""
CLASSIFY_WHY=""
classify_secret_param() {
  local param="/footbag/$TARGET/secrets/$1" rc=0
  CLASSIFIED=""
  CLASSIFY_WHY=""
  # --profile is omitted rather than passed empty when no profile was given.
  # `--profile ""` is not "use the ambient credentials": it names a profile that
  # does not exist, so the call fails and the parameter reads as unreadable,
  # which sent the operator to fix KMS access for what was a missing flag.
  local -a profile_args=()
  [[ -n "$AWS_PROFILE_ARG" ]] && profile_args=(--profile "$AWS_PROFILE_ARG")
  aws_read ParameterNotFound ssm get-parameter --name "$param" --with-decryption \
    --query 'Parameter.Value' --output text "${profile_args[@]}" || rc=$?
  case "$rc" in
    0)
      case "$AWS_OUT" in
        ''|TODO-*) CLASSIFIED="placeholder" ;;
        *)         CLASSIFIED="set" ;;
      esac
      ;;
    3) CLASSIFIED="absent" ;;
    *)
      CLASSIFIED="unreadable"
      CLASSIFY_WHY="$param could not be read: ${AWS_ERR}"
      ;;
  esac
  AWS_OUT=""
}

# Prints each classify_secret_param reason it is given, as part of a refusal.
print_read_reasons() {
  local why
  for why in "$@"; do
    if [[ -n "$why" ]]; then
      echo "  $why" >&2
    fi
  done
}

# Which Stripe endpoint this environment uses: the mode of the key it holds,
# read from the key's prefix, so a test-mode stage is never told to read the
# live endpoint. Leaves ENDPOINT_MODE empty when it cannot be read, which
# includes every run without --profile, and ENDPOINT_WHY saying why, with the
# tool's own error when the read failed.
ENDPOINT_WHY=""
read_endpoint_mode() {
  ENDPOINT_MODE=""
  ENDPOINT_WHY=""
  if [[ -z "$AWS_PROFILE_ARG" ]]; then
    ENDPOINT_WHY="no --profile"
    return 0
  fi
  local param="/footbag/$TARGET/secrets/stripe_secret_key"
  if ! aws_read "" ssm get-parameter --name "$param" --with-decryption \
      --query 'Parameter.Value' --output text --profile "$AWS_PROFILE_ARG"; then
    ENDPOINT_WHY="$param could not be read: ${AWS_ERR}"
    return 0
  fi
  case "$AWS_OUT" in
    rk_live_*|sk_live_*) ENDPOINT_MODE="live" ;;
    rk_test_*|sk_test_*) ENDPOINT_MODE="test" ;;
    *) ENDPOINT_WHY="the stored key has no live or test prefix" ;;
  esac
  AWS_OUT=""
}

# Stripe's view of this environment's endpoint, read by the endpoint script
# itself, which asks for the key at the terminal. Plain --verify passes only on
# exactly one enabled endpoint with the right events; the caller adds
# --expect-disabled for a disarm.
# Test seam (CI only): ARMING_ENDPOINT_CHECK_BIN replaces the endpoint script.
run_endpoint_check() {
  local endpoint_check="${ARMING_ENDPOINT_CHECK_BIN:-${REPO_ROOT}/scripts/create-stripe-endpoint.sh}"
  [[ -n "${ARMING_ENDPOINT_CHECK_BIN:-}" ]] \
    && echo "SYNTHETIC: ARMING_ENDPOINT_CHECK_BIN='${ARMING_ENDPOINT_CHECK_BIN}' -- this read proves nothing about Stripe." >&2
  bash "$endpoint_check" --target "$TARGET" --mode "$ENDPOINT_MODE" --verify "$@"
}

echo "== $SWITCH arming: $TARGET -> $STATE =="
echo ""
echo "tfvars: $TFVARS_PATH"
echo "  $TFVAR_NAME currently reads: ${CURRENT_TFVARS:-<absent>}"
echo ""

if (( DRY_RUN )); then
  echo "Would run, in order:"
  case "$PRECONDITION" in
    stripe-endpoint)
      echo "  1. Read from Stripe that this environment's webhook endpoint is DISABLED"
      echo "     (endpoint path $WEBHOOK_PATH). Disarming first leaves Stripe retrying"
      echo "     against a host that can no longer validate signatures."
      ;;
    payments-readiness)
      echo "  1. Confirm the Stripe credentials are actually in Parameter Store. An"
      echo "     armed production REFUSES TO BOOT unless the payment adapter is live"
      echo "     with a webhook secret present, so arming before activation has"
      echo "     finished takes production down instead of turning payments on."
      echo "     Then read from Stripe that this environment's webhook endpoint is"
      echo "     ENABLED. Both are read with --profile, never attested."
      ;;
    ses-readiness)
      echo "  1. Read the two SES values that live in the host env file, REFUSE if the"
      echo "     sender identity is missing (the live adapter requires it at boot, so"
      echo "     arming without it takes the host down), and confirm the rest. Without"
      echo "     the bounce and complaint queue, arming turns mail on with nothing"
      echo "     recording which addresses died, so a queue that is not a confirmed"
      echo "     subscriber of the feedback topic is refused; a subscribed queue"
      echo "     missing only from the host env file is reported, not refused."
      ;;
    outbox-drained)
      echo "  1. Confirm what happens to mail already queued. Disarming is not a"
      echo "     pause: a dark production drains queued mail into the stub sender,"
      echo "     where it is marked sent and never delivered later."
      echo "     To stop mail and then continue, the reversible lever is"
      echo "     scripts/outbound-mail-pause.sh, which needs no deploy."
      ;;
    screening-key)
      echo "  1. Classify /footbag/$TARGET/secrets/safe_browsing_api_key and REFUSE"
      echo "     unless it holds a real value. Arming with a placeholder or an"
      echo "     unreadable key fails every URL-bearing form on $TARGET, because a"
      echo "     screening lookup that cannot run is treated as a link that cannot"
      echo "     be cleared. This one is checked, not attested."
      ;;
    screening-exposure)
      echo "  1. Confirm the exposure. Going dark breaks nothing and shows nothing:"
      echo "     $TARGET keeps working and silently stops screening member-submitted"
      echo "     links against Google's malware and phishing corpus."
      ;;
    *)
      echo "  1. (no provider-side precondition for $SWITCH going $STATE)"
      ;;
  esac
  echo "  2. Rewrite $TFVAR_NAME = \"$STATE\" in $TFVARS_PATH (diff shown, confirmed)"
  if [[ "$SWITCH" == "payments" && "$STATE" == "dark" && "$TARGET" == "production" ]]; then
    echo "  3. If the production-live marker reads true (after launch), also pause payments"
    echo "     (payments_paused) on the host and read it back first, before the dark flag"
    echo "     is published: a dark host's stub checkout would otherwise grant tiers"
    echo "     without payment. An unreadable marker refuses the run before anything"
    echo "     changes. Then:"
    echo "     scripts/terraform-apply.sh --target $TARGET (publishes SSM app/$SSM_SUFFIX)"
  else
    echo "  3. scripts/terraform-apply.sh --target $TARGET (publishes SSM app/$SSM_SUFFIX)"
  fi
  echo "  4. Re-check this workstation's egress address, then:"
  echo "     ./deploy_to_aws.sh --target $TARGET   (code-only; never --all-data)"
  echo "  5. Verify with scripts/bringup-status.sh and report what to expect"
  if [[ "$SWITCH" == "payments" && "$STATE" == "dark" ]]; then
    echo ""
    echo "After disarming, the nightly reconciliation pass runs against the stub, which"
    echo "reports test mode: live-mode payments are set aside and counted on the pass's"
    echo "report, not raised. Test-mode rows, and rows whose mode was never recorded,"
    echo "are still compared against the stub's empty ledger and can be raised."
  fi
  if [[ "$SWITCH" == "email" && "$STATE" == "armed" ]]; then
    echo ""
    echo "Arming email also stops the check-email page rendering the verification"
    echo "link on screen. That on-screen link is keyed on the mail adapter being"
    echo "stubbed, so anyone mid-registration relies on real mail from that moment."
  fi
  cr_unproved "anything: a dry run changes and checks nothing"
  cr_finish
fi

# Every confirmation below is read from stdin, and this script is documented to
# run with stdin attached to the operator's terminal. Redirect anything into it
# and `read` consumes that instead: point an operator credential file at it and
# the host's sudo password silently becomes the answer to a confirmation prompt,
# and lands in the terminal scrollback of a failed comparison. Refusing a
# non-terminal stdin costs nothing here, because nothing this script does is
# scriptable anyway: every state change is gated on a typed phrase.
# Synthetic mode (--tfvars) is the CI test path: it rewrites a local file, stops
# before terraform and the deploy, and drives the prompts from piped stdin by
# design. It is never an operator invocation, so the terminal requirement below
# does not apply to it.
if [[ -z "$TFVARS_OVERRIDE" ]] && ! { [[ -t 0 ]] && [[ -t 1 ]] && [[ -t 2 ]]; }; then
  echo "ERROR: arming requires an interactive terminal for its typed confirmations," >&2
  echo "       but stdin/stdout/stderr are not all TTYs." >&2
  echo "       Re-run from an interactive shell. Do NOT redirect a credential file" >&2
  echo "       into this script: its prompts read stdin, so the credential would be" >&2
  echo "       consumed as an answer. Nothing has been changed." >&2
  exit 1
fi

# The state read below and the apply after it both reach the account, and
# terraform takes no profile of its own, so the identity this run uses is
# settled and proved here. Placed after the terminal guard, which decides
# whether the run can ask its questions at all, and before the first read, so a
# dead credential is named as one rather than reported as "not yet armed".
#
# Conditioned the same way the terminal guard above is: a run driven by a
# values-file override is the synthetic one, which stops before terraform and
# the deploy and reaches no account.
if [[ -z "$TFVARS_OVERRIDE" ]]; then
  # shellcheck source=lib/aws-profile.sh
  source "${REPO_ROOT}/scripts/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

# ── After launch, a payments disarm also pauses payments ─────────────────────
#
# Read on every resume point, because the pause itself happens at step 4. Only
# the exact value "true" means launched, matching the marker script; any other
# readable value is before launch. A read that fails refuses the run here,
# before anything changes: guessing "before launch" would open the stub checkout
# on a launched site, and guessing "after launch" would pause on a reason nobody
# can state. Synthetic mode without --profile reaches no AWS and reads nothing.
POST_LAUNCH_PAUSE=0
if [[ "$SWITCH" == "payments" && "$STATE" == "dark" && "$TARGET" == "production" ]]; then
  if [[ -n "$TFVARS_OVERRIDE" && -z "$AWS_PROFILE_ARG" ]]; then
    echo "SYNTHETIC: the production-live marker is not read without --profile; treated as before launch." >&2
  else
    marker_args=()
    [[ -n "$AWS_PROFILE_ARG" ]] && marker_args=(--profile "$AWS_PROFILE_ARG")
    if ! aws_read "" ssm get-parameter --name /footbag/production/app/production_live \
        --query 'Parameter.Value' --output text "${marker_args[@]}"; then
      echo "REFUSING: could not read /footbag/production/app/production_live: ${AWS_ERR}" >&2
      echo "" >&2
      echo "  After launch, disarming must also pause payments, because a dark host's stub" >&2
      echo "  checkout would let any member take a tier without paying. Without the marker" >&2
      echo "  this run cannot tell which side of launch it is on, so it does not guess." >&2
      echo "  Fix the profile's access to that parameter and re-run." >&2
      echo "" >&2
      echo "  Nothing has been changed." >&2
      exit 1
    fi
    MARKER_VALUE="$AWS_OUT"
    if [[ "$MARKER_VALUE" == "true" ]]; then
      POST_LAUNCH_PAUSE=1
    else
      echo "The production-live marker reads '${MARKER_VALUE}': before launch, so payments are not paused."
      echo ""
    fi
    unset marker_args MARKER_VALUE
  fi
fi

# Sets the payments pause on the host and reads it back, after launch only. One
# session on the shared wire: the password this run already holds,
# then the values, then the same root-side body the pause lever sends, so the
# append-only write and the read-back are the lever's own. Any failure stops the
# run before the dark flag is published and before the deploy: the stub on a
# launched site unpaused is the outcome this exists to prevent.
# Sends one pause-switch action (pause or status) to the host through the shared
# remote half, on one stream with one credential read, and sets PAUSE_STATE to
# the switch value the host reads back. Exits with what failed; `when` says in
# the message how far the run had got.
#
# The remote report helper goes ahead of the half on the same stream, so every
# problem the half meets is marked and listed in this run's closing report. Run
# in this shell, never in a command substitution, so those records survive. The
# session's output is kept in a temp file: its SWITCH_PAUSED line is the
# read-back judged below, and the rest is shown as before.
PAUSE_STATE=""
pause_switch_remote() {
  local action="$1" when="$2" alias="footbag-$TARGET" pass="" out=""
  PAUSE_STATE=""
  if ! arming_host_password; then
    cr_error "cannot reach the payments pause: ${ARMING_CRED_WHY}."
    echo "       $when" >&2
    exit 1
  fi
  pass="$ARMING_PASS"
  require_ssh_alias "$alias" || exit 1
  SUDO_PASS="$pass"; export -n SUDO_PASS
  require_host_is "$alias" "$TARGET" || exit 1
  send_pause() {
    {
      printf '%s\n' "$pass"
      printf 'DB_FILE=%q\n' "/srv/footbag/db/footbag.db"
      printf 'CONFIG_KEY=%q\n' 'payments_paused'
      printf 'ACTION=%q\n' "$action"
      printf 'REASON=%q\n' "payments disarmed after launch by scripts/arming.sh; the stub checkout would grant tiers without payment"
      printf 'ACTOR=%q\n' ''
      cat "$REPO_ROOT/scripts/lib/closing-report-remote.sh" \
        "$REPO_ROOT/scripts/internal/runtime-pause-remote.sh"
    } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash'
  }
  # The session's lines are shown as they arrive; only the SWITCH_PAUSED line
  # the switch is read from is written to $out, never the rest of the stream.
  pause_read() {
    local line
    send_pause | while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" == SWITCH_PAUSED=* ]]; then
        printf '%s\n' "$line"
      else
        printf '%s\n' "$line" >&2
      fi
    done
    return "${PIPESTATUS[0]}"
  }
  out="$(mktemp "${TMPDIR:-/tmp}/footbag-arming-pause.XXXXXX")"
  ARMING_TMPS+=("$out")
  if ! cr_run_marked "payments pause (${action}) on ${alias}" -- pause_read > "$out"; then
    cr_error "the payments pause step failed on $alias."
    echo "       $when" >&2
    exit 1
  fi
  PAUSE_STATE="$(sed -n 's/^SWITCH_PAUSED=//p' "$out" | tail -1)"
}

# Called at step 3, before the dark flag is published, and again at step 4,
# where it does nothing if this run already set it, so a resume from step 4
# still pauses before the deploy. `when` is what a failure says about how far
# the run had got.
PAUSE_TAKEN=0
PAUSE_BEFORE_APPLY="Nothing has been published or deployed: the flag still reads as it did. Resume with --from-step 3."
PAUSE_BEFORE_DEPLOY="The dark flag is already published, but nothing has been deployed. Resume with --from-step 4 before any other deploy, which would put the stub checkout on a launched site unpaused."
post_launch_pause() {
  (( POST_LAUNCH_PAUSE )) || return 0
  if (( PAUSE_TAKEN )); then
    return 0
  fi
  local when="$1" state=""
  echo "  Pausing payments (production is live)."
  pause_switch_remote pause "$when"
  state="$PAUSE_STATE"
  if [[ "$state" != "1" ]]; then
    cr_error "the payments pause did not take: the host reads '${state:-nothing}', not 1."
    echo "       $when" >&2
    exit 1
  fi
  PAUSE_TAKEN=1
  cr_proved "the payments pause on $TARGET reads 1 on the host before the dark flag is deployed"
  echo "  payments on $TARGET: PAUSED (read back from the host). New purchases and"
  echo "  donations are refused; webhooks keep settling money already in flight."
  echo ""
}

# The status view's Payments row says nothing about the pause, so a launched
# disarm proves it separately, on every run, a resumed one included: a run that
# crashed after step 4's deploy, or resumed past it, must not report a verified
# dark production while new purchases are still accepted.
verify_pause_held() {
  (( POST_LAUNCH_PAUSE )) || return 0
  local now=""
  pause_switch_remote status "The disarm itself is in place; resume with --from-step 4 to set the pause."
  now="$PAUSE_STATE"
  if [[ "$now" != "1" ]]; then
    cr_error "payments are dark but the payments pause reads '${now:-nothing}', not 1."
    echo "       New purchases are not refused, so the stub checkout could grant tiers" >&2
    echo "       without payment. Resume with --from-step 4 to set it." >&2
    exit 1
  fi
  echo "  payments pause on $TARGET: PAUSED (read back from the host)."
  cr_proved "the payments pause on $TARGET still reads 1 on the host after the deploy"
}

# A launched production already dark everywhere still owes the pause: the dark
# host runs the stub checkout whichever run took it dark, and a pause resumed
# since then leaves tiers free for the taking. So the already-dark stop reads the
# switch first, and asks for nothing when it holds. When it does not, setting it
# is a production change, so it is stated and confirmed with a typed APPLY, as
# the pause lever confirms the same write, then set and read back.
already_dark_pause() {
  (( POST_LAUNCH_PAUSE )) || return 0
  pause_switch_remote status "Nothing has been changed. Re-run to set the pause."
  if [[ "$PAUSE_STATE" == "1" ]]; then
    echo "  payments pause on $TARGET: PAUSED (read back from the host)."
    cr_proved "the payments pause on $TARGET reads 1 on the host, as a launched site with payments dark needs"
    return 0
  fi
  echo ""
  echo "Production is live and payments are dark, but the payments pause reads"
  echo "'${PAUSE_STATE:-nothing}', not 1. The dark host runs the stub checkout, so until it"
  echo "is paused any member can take a tier without paying. This sets the pause on"
  echo "$TARGET and reads it back. Nothing is deployed."
  echo ""
  tty_discard_pending
  printf "Type 'APPLY' to pause payments on %s: " "$TARGET"
  read -r TYPED
  if [[ "$TYPED" != "APPLY" ]]; then
    echo "Aborted: nothing has been changed. New purchases are still not refused." >&2
    exit 1
  fi
  pause_switch_remote pause "Nothing has been changed. Re-run to set the pause."
  if [[ "$PAUSE_STATE" != "1" ]]; then
    cr_error "the payments pause did not take: the host reads '${PAUSE_STATE:-nothing}', not 1."
    echo "       Re-run to set it." >&2
    exit 1
  fi
  echo "  payments on $TARGET: PAUSED (read back from the host). New purchases and"
  echo "  donations are refused; webhooks keep settling money already in flight."
  cr_proved "the payments pause on $TARGET reads 1 on the host after this run set it"
}

# ── Already there? Then say so and stop, before asking for anything ──────────
#
# Arming is three places that must agree: the tfvars flag, the SSM parameter the
# apply publishes, and the adapter the host derives at deploy time. When all three
# already read the requested state there is no work, and a run that asks the
# operator to attest to provider-side facts and then authorise an apply and a
# deploy is asking permission to redo what it has just finished reporting as done.
# That is the operator-script rule's idempotency invariant, and it was being
# broken in the loudest possible way: two typed confirmations for a no-op.
#
# The short-circuit needs positive evidence from all three, and it is deliberately
# conservative about what counts. A read it could not take is not agreement: no
# --profile means no SSM read, no host sudo password means no host read, and either
# one leaves the possibility this run exists to fix, which is the half-applied
# state where the tfvars says one thing and the host does another. So a missing
# read falls through to the full sequence and says why, and a disagreement falls
# through naming the part that is behind. Only unanimity stops.
#
# A resume (--from-step) never short-circuits: the operator has said which step to
# start at, and second-guessing that with a state read is how a resume silently
# does nothing.
#
# Synthetic mode is not excluded, deliberately: the check has to be reachable by a
# test, and there it cannot fire by accident, because a run with no --profile and
# no host sudo password takes neither of the two reads it requires.
if (( FROM_STEP <= 1 )) && [[ "$MODE" != "status" ]]; then
  read_ssm_armed
  sc_ssm="$SSM_ARMED"
  read_host_armed_value
  sc_host="$HOST_ARMED_VALUE"
  if [[ "$CURRENT_TFVARS" == "$STATE" && "$sc_ssm" == "$STATE" && "$sc_host" == "$STATE" ]]; then
    echo "Already $STATE, in all three places that have to agree:"
    echo "  tfvars ($TFVARS_PATH): $TFVAR_NAME = $CURRENT_TFVARS"
    echo "  SSM (/footbag/$TARGET/app/$SSM_SUFFIX): $sc_ssm"
    echo "  host footbag-$TARGET (/srv/footbag/env): $HOST_ARMED_VAR=$sc_host"
    echo ""
    if (( POST_LAUNCH_PAUSE )); then
      echo "The switch needs nothing, so nothing is applied or deployed. Production is"
      echo "live, so the payments pause is read next. The adapter the host derives from"
      echo "this switch is reported by:"
    else
      echo "Nothing to do, so nothing was asked and nothing was run. The adapter the"
      echo "host derives from this switch is reported by:"
    fi
    echo "  scripts/bringup-status.sh --target $TARGET"
    echo ""
    echo "To re-publish the parameter and re-derive the adapter anyway, name the step:"
    echo "  scripts/arming.sh --target $TARGET --switch $SWITCH --state $STATE --from-step 3"
    cr_proved "the tfvars, the SSM parameter and the host env file all read $STATE"
    already_dark_pause
    cr_finish
  fi
  if [[ "$CURRENT_TFVARS" == "$STATE" ]]; then
    # Worth stating rather than quietly proceeding: this is the shape the script
    # exists for, and the operator should know which half is behind before they
    # start typing.
    if [[ "$sc_ssm" != "$STATE" ]] || [[ "$sc_host" != "$STATE" ]]; then
      echo "NOTE: the tfvars already reads \"$STATE\", so this run is finishing a"
      echo "      sequence rather than starting one:"
      echo "        SSM (/footbag/$TARGET/app/$SSM_SUFFIX): $sc_ssm"
      echo "        host footbag-$TARGET: ${sc_host}"
      echo "      A value shown as not-read is a read this run could not take, not a"
      echo "      value that disagrees; pass --profile, and give the host sudo"
      echo "      password, to have both checked."
      echo ""
    fi
  fi
  unset sc_ssm sc_host
fi

# ── Step 1: the provider side, which this script cannot do for you ───────────
if (( FROM_STEP <= 1 )) && [[ "$PRECONDITION" == "inert" ]]; then
  echo "-- step 1: provider precondition --"
  echo ""
  if [[ "$SWITCH" == "payments" ]]; then provider="the Stripe simulation"; else provider="the simulated-email card"; fi
  echo "Nothing to do here: the $SWITCH switch is inert on $TARGET. $TARGET always runs"
  echo "$provider, whatever this switch says, so there is no live provider step to"
  echo "settle before moving it. On production this step asks before going on."
  echo ""
fi

# The read-only checks below run on every resume point, not only from step 1:
# a resume past them is how an operator gets back on track after a failure, and
# nothing that failed since makes them true. Only the prompts that ask the
# operator to confirm are step 1's alone.
if [[ "$PRECONDITION" == "ses-readiness" ]]; then
  echo "-- step 1: SES readiness --"
  echo ""
  read_host_ses_values
  echo ""

  # Refused rather than asked. This is the one item that takes production DOWN
  # rather than degrading it: the live adapter requires the value at boot and the
  # compose file interpolates it with no default, so arming without it
  # crash-loops the host. The script already refuses rather than asks on the one
  # other precondition it can settle, for the reason stated there -- a check that
  # cannot be defeated by a distracted 'yes' is worth more than a typed
  # confirmation -- and this one now qualifies.
  if [[ "$HOST_SES_IDENTITY_STATE" == "absent" ]]; then
    echo "REFUSING: SES_FROM_IDENTITY is not set in /srv/footbag/env on $TARGET." >&2
    echo "" >&2
    echo "  Arming email makes the mail adapter live, and the live adapter requires that" >&2
    echo "  value at boot. The compose file interpolates it with no default, so the" >&2
    echo "  containers would crash-loop and $TARGET would be down rather than degraded." >&2
    echo "" >&2
    echo "  A host missing it has not been deployed since the sender parameter existed," >&2
    echo "  and verify-host-env.sh cannot warn you while the host is still dark, because" >&2
    echo "  its SES checks self-neutralise until the adapter is live. That is why this is" >&2
    echo "  checked here." >&2
    echo "" >&2
    echo "  The deploy syncs it from the sender parameter Terraform publishes. Apply the" >&2
    echo "  environment's tree, deploy, then re-run:" >&2
    echo "    ./deploy_to_aws.sh --target $TARGET" >&2
    echo "" >&2
    echo "  Nothing has been changed. Email stays dark, which is the safe state." >&2
    exit 1
  fi

  read_ses_production_access

  # Refused rather than asked, for the same reason as the value above: this one
  # is readable from here. In the sending sandbox an armed adapter reaches only
  # individually verified addresses, so registration and reset mail to everyone
  # else is accepted by the platform and silently delivered to nobody.
  if [[ "$SES_PRODUCTION_ACCESS_STATE" == "sandbox" ]]; then
    echo "REFUSING: the AWS account is in the SES sending sandbox." >&2
    echo "" >&2
    echo "  Arming email makes the mail adapter live, but in the sandbox SES accepts a" >&2
    echo "  send only to an individually verified recipient. Every other member gets" >&2
    echo "  nothing, and the platform reports the send as successful, so the failure is" >&2
    echo "  invisible from inside the application." >&2
    echo "" >&2
    echo "  Request production access for the account, then re-run." >&2
    echo "" >&2
    echo "  Nothing has been changed. Email stays dark, which is the safe state." >&2
    exit 1
  fi

  echo "Arming email with any of these unmet does harm rather than nothing:"
  echo ""
  case "$HOST_SES_IDENTITY_STATE" in
    present)
      echo "  0. SES_FROM_IDENTITY in /srv/footbag/env ..... CHECKED, present (host)"
      ;;
    *)
      echo "  0. SES_FROM_IDENTITY in /srv/footbag/env ..... NOT READ (host)"
      echo "     This is the one that takes production DOWN rather than degrading"
      echo "     it: the live adapter requires it at boot, the compose file has no"
      echo "     default for it, and a code-only deploy neither writes nor checks"
      echo "     it. verify-host-env.sh cannot warn you while the host is still"
      echo "     dark, because its SES checks self-neutralise until the adapter is"
      echo "     live. It was not read on this run, so arming is refused below."
      ;;
  esac
  case "$HOST_SES_QUEUE_STATE" in
    present)
      echo "  a. SES_FEEDBACK_QUEUE_URL in /srv/footbag/env . CHECKED, present (host)"
      ;;
    absent)
      # Reported here rather than refused: boot deliberately does not require
      # the queue, because a queue is created and subscribed independently of
      # a deploy. The arming is still refused below unless the queue is a
      # confirmed subscriber of the feedback topic.
      echo "  a. SES_FEEDBACK_QUEUE_URL in /srv/footbag/env . CHECKED, ABSENT (host)"
      echo "     Nothing will record a bounce: sending carries on while the"
      echo "     platform's view of which mailboxes are dead stops being updated."
      echo "     This does not stop the host; arming is refused below unless the"
      echo "     queue is a confirmed subscriber of the feedback topic. Fix it with:"
      echo "     scripts/activate-notification-feeds.sh --target $TARGET --state on"
      echo "     (the flag, the apply that publishes the queue, and the deploy that syncs it)"
      ;;
    *)
      echo "  a. SES_FEEDBACK_QUEUE_URL in /srv/footbag/env . NOT READ (host)"
      echo "     Without it nothing records a bounce: sending carries on while the"
      echo "     platform's view of which mailboxes are dead stops being updated."
      echo "     It was not read on this run, so arming is refused below."
      ;;
  esac
  read_ses_send_facts
  # Each line states what was read, judged by the same test as its refusal
  # below, so the list cannot read met above a refusal that says unmet.
  if [[ -z "$SES_FACTS_UNREAD" ]]; then
    if [[ "$SES_QUEUE_SUBSCRIBED" == yes ]]; then
      echo "  b. Feedback queue subscribed to the topic .. CHECKED, confirmed (aws)"
    else
      echo "  b. Feedback queue subscribed to the topic .. CHECKED, NOT CONFIRMED (aws)"
    fi
    if [[ "${SES_SENDER_VERIFIED,,}" == true ]]; then
      echo "  c. Sender identity ${SES_SENDER} ............. CHECKED, verified (aws)"
    else
      echo "  c. Sender identity ${SES_SENDER} ............. CHECKED, NOT VERIFIED, reads ${SES_SENDER_VERIFIED:-nothing} (aws)"
    fi
  fi
  case "$SES_PRODUCTION_ACCESS_STATE" in
    enabled)
      echo "  d. The account is out of the SES sandbox . CHECKED, production access (aws)"
      ;;
    *)
      echo "  d. The account is OUT of the SES sandbox. Inside it, mail is accepted and"
      echo "     delivered only to individually verified addresses, so 'live' silently"
      echo "     reaches nobody. Not read on this run (${SES_PRODUCTION_ACCESS_WHY:-not read}),"
      echo "     so arming is refused below."
      ;;
  esac
  if [[ -z "$SES_FACTS_UNREAD" ]]; then
    echo "  e. DKIM signing for ${SES_SENDER_DOMAIN} ............... CHECKED, ${SES_DKIM_STATUS} (aws)"
    echo "     DMARC record at _dmarc.${SES_SENDER_DOMAIN} ......... CHECKED, $([[ "$SES_DMARC_PRESENT" == yes ]] && echo present || echo ABSENT) (dns)"
    if [[ "$SES_DMARC_PRESENT" != yes && "$SES_MAIL_DAY_DONE" == no ]]; then
      echo "     Expected before mail day: the mail-day apply publishes it."
    fi
  fi
  echo ""

  # Nothing here is attested: every item is read, and an item this run could
  # not read, or read as unmet, refuses the arming. Email stays dark meanwhile,
  # which is the safe state.
  ses_refuse() {
    echo "REFUSING: $1" >&2
    echo "" >&2
    echo "  Nothing has been changed. Email stays dark, which is the safe state." >&2
    exit 1
  }
  unread=()
  [[ "$HOST_SES_IDENTITY_STATE" == "unchecked" ]] && unread+=("0")
  [[ "$HOST_SES_QUEUE_STATE" == "unchecked" ]] && unread+=("a")
  if [[ -n "$SES_FACTS_UNREAD" ]]; then
    unread+=("b" "c")
    [[ "$SES_PRODUCTION_ACCESS_STATE" == "unchecked" ]] && unread+=("d")
    unread+=("e")
  elif [[ "$SES_PRODUCTION_ACCESS_STATE" == "unchecked" ]]; then
    unread+=("d")
  fi
  if (( ${#unread[@]} )); then
    why="$SES_FACTS_UNREAD"
    if [[ "$SES_PRODUCTION_ACCESS_STATE" == "unchecked" && -n "$SES_PRODUCTION_ACCESS_WHY" \
          && "$SES_PRODUCTION_ACCESS_WHY" != "$SES_FACTS_UNREAD" ]]; then
      why="${why:+$why; }${SES_PRODUCTION_ACCESS_WHY}"
    fi
    why="${why:-the host was not read}"
    ses_refuse "${unread[*]} could not be read on this run (${why}); email is never armed on an attestation."
  fi
  [[ "$SES_QUEUE_SUBSCRIBED" == yes ]] \
    || ses_refuse "the bounce and complaint queue is not a confirmed subscriber of the feedback topic, so no bounce would be recorded. Turn the feeds on with scripts/activate-notification-feeds.sh --target $TARGET --state on, then re-run."
  [[ "${SES_SENDER_VERIFIED,,}" == true ]] \
    || ses_refuse "the sender identity ${SES_SENDER} is not verified for sending with AWS (it reads ${SES_SENDER_VERIFIED})."
  [[ "$SES_DKIM_STATUS" == SUCCESS ]] \
    || ses_refuse "DKIM signing for ${SES_SENDER_DOMAIN} reads ${SES_DKIM_STATUS}, not SUCCESS, so mail would land in spam at the major providers."
  [[ "$SES_DMARC_PRESENT" == yes || "$SES_MAIL_DAY_DONE" == no ]] \
    || ses_refuse "_dmarc.${SES_SENDER_DOMAIN} serves no DMARC record."

  if (( FROM_STEP <= 1 )); then
    tty_discard_pending
    echo "Everything above was read just now, from the host, from AWS or from DNS."
    printf "Type 'APPLY' to arm email: "
    read -r TYPED
    if [[ "$TYPED" != "APPLY" ]]; then
      echo "Aborted: nothing has been changed. Email stays dark, which is the safe" >&2
      echo "state: the check-email page keeps rendering the verification link on" >&2
      echo "screen, so registration still works end to end." >&2
      exit 1
    fi
  fi
  echo ""
fi

if (( FROM_STEP <= 1 )) && [[ "$PRECONDITION" == "outbox-drained" ]]; then
  echo "-- step 1: what happens to mail already queued --"
  echo ""
  echo "Disarming email is not a pause. A dark production drains the outbox into"
  echo "the stub sender, exactly like staging: every queued message, and every one"
  echo "queued after, is marked sent, shown on the simulated-email card, and never"
  echo "delivered later, not even when email is armed again."
  echo ""
  echo "If the intent is to stop mail and then continue, the reversible lever is"
  echo "  scripts/outbound-mail-pause.sh --target $TARGET --pause --reason '...'"
  echo "which stops the drain in seconds without a deploy and keeps the queue."
  echo "Disarm when the sender itself must go away, not merely stop."
  echo ""
  tty_discard_pending
  printf "Type 'APPLY' to disarm email anyway: "
  read -r TYPED
  if [[ "$TYPED" != "APPLY" ]]; then
    echo "Aborted: nothing has been changed. Email stays armed." >&2
    exit 1
  fi
  echo ""
fi

# Every item here is read, never attested, and runs on every resume point. The
# reads need --profile, and a run without one was refused at its invocation.
if [[ "$PRECONDITION" == "payments-readiness" ]]; then
  echo "-- step 1: Stripe credentials and webhook endpoint --"
  echo ""
  echo "Arming payments makes the deploy derive PAYMENT_ADAPTER=live. A production"
  echo "host refuses to boot with the live adapter unless the Stripe webhook secret"
  echo "is present, so arming before activation has finished does not turn payments"
  echo "on: it takes the site down, and getting back up means editing the values"
  echo "file, applying, and deploying again while it stays down."
  echo ""
  echo "This environment's webhook endpoint must also be enabled in Stripe. A disarm"
  echo "leaves it disabled, and an armed host behind a disabled endpoint takes money"
  echo "while every payout and refund event goes undelivered. Re-enable it in the"
  echo "Stripe Dashboard, or with scripts/create-stripe-endpoint.sh --target $TARGET"
  echo "--mode <live|test> --verify --repair."
  echo ""
  classify_secret_param stripe_secret_key
  KEY_STATE="$CLASSIFIED"; KEY_WHY="$CLASSIFY_WHY"
  classify_secret_param stripe_webhook_secret
  WS_STATE="$CLASSIFIED"; WS_WHY="$CLASSIFY_WHY"
  echo "  Stripe API key parameter:      $KEY_STATE"
  echo "  Stripe webhook secret parameter: $WS_STATE"
  echo ""
  if [[ "$KEY_STATE" != "set" || "$WS_STATE" != "set" ]]; then
    echo "Aborted: nothing has been changed. Arming now would stop the host booting." >&2
    print_read_reasons "$KEY_WHY" "$WS_WHY"
    echo "Run scripts/activate-payments.sh --target $TARGET --profile <profile> first," >&2
    echo "then re-run this. If a parameter reads unreadable, fix what the error above" >&2
    echo "names rather than arming past it: this check is the only thing standing" >&2
    echo "between a missing secret and a production outage." >&2
    exit 1
  fi
  echo "  Both parameters hold real values."
  echo ""
  read_endpoint_mode
  if [[ -z "$ENDPOINT_MODE" ]]; then
    echo "REFUSING: which Stripe endpoint to read is not known (${ENDPOINT_WHY}). Nothing has been changed." >&2
    exit 1
  fi
  if ! run_endpoint_check; then
    echo "REFUSING: Stripe did not read exactly one enabled, correct ${ENDPOINT_MODE} endpoint for this environment; the read's own report above says why. A disabled endpoint must be re-enabled first, in the Stripe Dashboard or with scripts/create-stripe-endpoint.sh --target $TARGET --mode ${ENDPOINT_MODE} --verify --repair. Nothing has been changed." >&2
    exit 1
  fi
  echo ""
fi

if [[ "$PRECONDITION" == "screening-key" ]]; then
  echo "-- step 1: URL screening key --"
  echo ""
  echo "Arming screening makes the deploy derive SAFE_BROWSING_ADAPTER=live, and the"
  echo "live adapter needs a real key from Parameter Store. Without one it cannot"
  echo "clear a link, and a link it cannot clear is refused: every URL-bearing form"
  echo "on $TARGET starts rejecting valid input. That is an outage, not a partial"
  echo "arming, so this is checked here rather than attested."
  echo ""
  classify_secret_param safe_browsing_api_key
  KEY_STATE="$CLASSIFIED"
  echo "  Safe Browsing key parameter: $KEY_STATE"
  echo ""
  if [[ "$KEY_STATE" != "set" ]]; then
    echo "Aborted: nothing has been changed. Arming now would break every URL-bearing" >&2
    echo "form on $TARGET." >&2
    print_read_reasons "$CLASSIFY_WHY"
    echo "Store the key first:" >&2
    echo "  scripts/provision-url-screening-key.sh --target $TARGET store" >&2
    echo "then re-run this. If the parameter reads unreadable, fix what the error above" >&2
    echo "names rather than arming past it: this check is the only thing standing" >&2
    echo "between a missing key and a site that refuses every link." >&2
    exit 1
  fi
  echo "  The key holds a real value."
  echo ""
fi

if (( FROM_STEP <= 1 )) && [[ "$PRECONDITION" == "screening-exposure" ]]; then
  echo "-- step 1: screening exposure --"
  echo ""
  echo "Disarming screening is silent. $TARGET keeps working, every page looks the"
  echo "same, and member-submitted links stop being checked against Google's malware"
  echo "and phishing corpus. Nothing alarms on it; the parameter history and this"
  echo "confirmation are the only record that it was deliberate."
  echo ""
  tty_discard_pending
  printf "Type 'APPLY' to confirm that is what you mean: "
  read -r TYPED
  if [[ "$TYPED" != "APPLY" ]]; then
    echo "Aborted: nothing has been changed. Screening stays armed." >&2
    exit 1
  fi
  echo ""
fi

if [[ "$PRECONDITION" == "stripe-endpoint" ]]; then
  echo "-- step 1: Stripe webhook endpoint --"
  echo ""
  read_endpoint_mode
  if [[ -z "$ENDPOINT_MODE" ]]; then
    echo "REFUSING: the mode of this environment's Stripe key could not be read (${ENDPOINT_WHY}), so which endpoint to read is not known. Nothing has been changed." >&2
    exit 1
  fi
  if (( FROM_STEP <= 1 )); then
    echo "Disable this environment's ${ENDPOINT_MODE} webhook endpoint in the Stripe Dashboard"
    echo "before this host goes dark (Developers > Webhooks > the endpoint > Disable). Its"
    echo "path is $WEBHOOK_PATH on this environment's public base URL."
    echo ""
    echo "A dark host verifies signatures against the stub secret, so every live"
    echo "delivery fails with 400. Stripe retries for days and then disables the"
    echo "endpoint itself — typically right when the payout events arrive."
    echo ""
    if (( POST_LAUNCH_PAUSE )); then
      echo "Production is live, so payments will also be PAUSED by this run, before the"
      echo "dark flag is published: a dark host's stub checkout records a purchase"
      echo "without taking money, so new purchases and donations are refused instead."
      echo "Webhooks keep processing."
      echo "Re-arming does not clear the pause; scripts/payments-pause.sh --resume does."
      echo ""
    fi
    tty_discard_pending
    printf "Press Enter once it is disabled; this run then reads it from Stripe."
    read -r _ || true
    echo ""
  fi
  # Passes only when Stripe lists this environment's endpoint disabled and none
  # at its address enabled.
  if ! run_endpoint_check --expect-disabled; then
    echo "REFUSING: Stripe did not read this environment's ${ENDPOINT_MODE} endpoint as disabled; the read's own report above says why. Nothing has been changed." >&2
    exit 1
  fi
  echo ""
fi

# ── Step 2: the declared value ───────────────────────────────────────────────
if (( FROM_STEP <= 2 )); then
  echo "-- step 2: tfvars --"
  if [[ "$CURRENT_TFVARS" == "$STATE" ]]; then
    echo "  $TFVAR_NAME is already \"$STATE\"; leaving the file alone."
  else
    if ! grep -qE "^[[:space:]]*${TFVAR_NAME}[[:space:]]*=" "$TFVARS_PATH"; then
      echo "ERROR: no $TFVAR_NAME assignment found in $TFVARS_PATH." >&2
      echo "       Add one rather than letting this script invent the line." >&2
      exit 1
    fi
    TFVARS_TMP="$(mktemp "${TMPDIR:-/tmp}/footbag-tfvars.XXXXXX")"
    ARMING_TMPS+=("$TFVARS_TMP")
    STATE_VALUE="$STATE" VAR_NAME="$TFVAR_NAME" awk '
      BEGIN { pattern = "^[ \t]*" ENVIRON["VAR_NAME"] "[ \t]*=" }
      $0 ~ pattern && !done {
        match($0, pattern "[ \t]*")
        printf "%s\"%s\"\n", substr($0, 1, RLENGTH), ENVIRON["STATE_VALUE"]
        done = 1
        next
      }
      { print }
    ' "$TFVARS_PATH" > "$TFVARS_TMP"

    echo ""
    # diff exits 1 when the files differ, which is the point of showing it; only
    # its exit 2, a file it could not read, stops the run.
    diff -u "$TFVARS_PATH" "$TFVARS_TMP" || [[ $? == 1 ]]
    echo ""
    tty_discard_pending
    printf "Type APPLY to write this change to %s: " "$TFVARS_PATH"
    read -r CONFIRM
    if [[ "$CONFIRM" != "APPLY" ]]; then
      echo "Aborted: tfvars not changed." >&2
      exit 1
    fi
    tfvars_replace "$TFVARS_PATH" < "$TFVARS_TMP"
    echo "  $TFVAR_NAME = \"$STATE\" written."
  fi
  echo ""
fi

# Runs the status view and, for payments on production, judges it. The view
# always exits 0 and reports, so its verdict is read from the Payments row:
# armed must be the DONE row naming the live adapter, dark must be the stub row.
# Anything else, a status that cannot be read included, fails the run and prints
# what was read, rather than handing the operator a report to interpret.
verify_outcome() {
  local status_out="" status_rc=0 payments_row=""
  local -a args=(--target "$TARGET")
  [[ -n "$AWS_PROFILE_ARG" ]] && args+=(--profile "$AWS_PROFILE_ARG")
  # The status view reads the host env file, which needs the sudo password on
  # its stdin. This script's own stdin is the operator's terminal, so the
  # password this run already holds is handed on, by process substitution and
  # never in argv; production's carries the handoff marker, so the view takes it
  # rather than asking again. Without one the remote probe is skipped and its
  # rows come back UNKNOWN, which reads as a verification that ran rather than
  # one that did not.
  local have_pass=0
  arming_host_password && have_pass=1
  if (( have_pass )) && [[ "$TARGET" == production ]]; then
    status_out="$(FOOTBAG_HOST_PASSWORD_HANDOFF=1 "${STATUS_CMD[@]}" "${args[@]}" < <(printf '%s\n' "$ARMING_PASS") 2>&1)" || status_rc=$?
  elif (( have_pass )); then
    status_out="$("${STATUS_CMD[@]}" "${args[@]}" < <(printf '%s\n' "$ARMING_PASS") 2>&1)" || status_rc=$?
  else
    status_out="$("${STATUS_CMD[@]}" "${args[@]}" --skip-remote 2>&1)" || status_rc=$?
  fi
  printf '%s\n' "$status_out"
  if (( ! have_pass )); then
    echo ""
    echo "The host-side rows above are UNKNOWN because they were not read, not because"
    echo "the host is in an unknown state: ${ARMING_CRED_WHY}."
    echo "Put that right and step 1 checks its two host values as well."
    echo "For the full picture, re-run:"
    if [[ "$TARGET" == production ]]; then
      echo "  bash scripts/bringup-status.sh --target $TARGET${AWS_PROFILE_ARG:+ --profile $AWS_PROFILE_ARG}"
      echo "  (it asks for the host sudo password once at the terminal)"
    else
      echo "  < ${OPERATOR_CREDENTIAL_DISPLAY:-~/AWS/<your credential file>} bash scripts/bringup-status.sh --target $TARGET${AWS_PROFILE_ARG:+ --profile $AWS_PROFILE_ARG}"
    fi
  fi
  echo ""
  if [[ "$SWITCH" != "payments" || "$TARGET" != "production" ]]; then
    # Listed in the closing report, not only printed: the operator is about to
    # judge the rows above by eye, and a status view that failed part-way is the
    # thing that judgement must not miss.
    if (( status_rc != 0 )); then
      cr_warn "the status view exited $status_rc; read its rows with that in mind: $(tail -n 1 <<<"$status_out")"
    fi
    echo "Confirm above that the host reads $SWITCH $STATE and that $ADAPTER_LABEL is"
    echo "$([[ "$STATE" == "armed" ]] && echo live || echo stub). The go-live marker is not touched by arming;"
    echo "move it deliberately with scripts/production-live-marker.sh if that is what you meant."
    cr_unproved "that $TARGET reads $SWITCH $STATE: the status view's rows are for the operator to confirm"
    return 0
  fi
  if (( status_rc != 0 )); then
    cr_error "could not read the status of $TARGET (the status view exited $status_rc)."
    echo "       The run is not reported as a success: nothing confirms the host reads" >&2
    echo "       payments $STATE. Re-run scripts/bringup-status.sh and check it by hand." >&2
    exit 1
  fi
  payments_row="$(printf '%s\n' "$status_out" | grep -E '^ *3\. Payments ' | tail -1 || true)"
  if [[ "$STATE" == "armed" ]]; then
    if [[ "$payments_row" =~ DONE[[:space:]]+armed: && "$payments_row" == *"PAYMENT_ADAPTER=live"* ]]; then
      echo "VERIFIED: $TARGET reads payments armed, on the live adapter."
      cr_proved "the status view reads payments armed on the live adapter on $TARGET"
    elif [[ "$payments_row" == *"PAYMENTS_ARMED: armed, SSM key: test, PAYMENT_ADAPTER: live, webhook secret: set, production-live marker: false"* ]]; then
      # Before go-live the test-mode exercise arms production on a test key by
      # design, and the status view leaves that row pending because a test key
      # is not the launch key. Only that exact state passes here: armed, the
      # live adapter, a test key, the signing secret set and the marker false.
      echo "VERIFIED: $TARGET reads payments armed, on the live adapter with a test-mode key, before go-live."
      cr_proved "the status view reads payments armed on the live adapter on $TARGET, with a test-mode key while the production-live marker reads false"
    else
      cr_error "$TARGET does not read payments armed and live after the deploy."
      echo "       It reads: ${payments_row:-<no Payments row in the status view>}" >&2
      exit 1
    fi
  else
    if [[ "$payments_row" == *"payments dark (stub adapter"* ]]; then
      echo "VERIFIED: $TARGET reads payments dark, on the stub adapter."
      cr_proved "the status view reads payments dark on the stub adapter on $TARGET"
    else
      cr_error "$TARGET does not read payments dark on the stub after the deploy."
      echo "       It reads: ${payments_row:-<no Payments row in the status view>}" >&2
      exit 1
    fi
  fi
  echo "The go-live marker is not touched by arming; move it deliberately with"
  echo "scripts/production-live-marker.sh if that is what you meant."
}

SYNTHETIC=0
[[ -n "$TFVARS_OVERRIDE" ]] && SYNTHETIC=1

if (( SYNTHETIC )); then
  echo "-- synthetic mode: stopping before terraform and deploy --"
  echo "Would next run:"
  echo "  scripts/terraform-apply.sh --target $TARGET"
  echo "  $DEPLOY_CMD --target $TARGET ${DEPLOY_ARGS[*]}"
  # With an injected apply command, step 3's call runs against it, so its
  # arguments and a failure's stop before the deploy are observable. With an
  # injected deploy command as well, the post-launch pause runs ahead of it, as
  # at step 3, so its ordering against the publish is observable too.
  if [[ -n "${ARMING_TERRAFORM_APPLY:-}" ]] && (( FROM_STEP <= 3 )); then
    if [[ -n "${ARMING_DEPLOY_CMD:-}" ]]; then
      post_launch_pause "$PAUSE_BEFORE_APPLY"
    fi
    apply_switch
  fi
  # Test seam. With an injected deploy command, run that one command so its
  # argument list is observable, then stop. Nothing else in the real sequence
  # runs: no terraform, no SSH, no host probe, and not the egress lookup either.
  # The flags carried here are a safety property, so a test that cannot execute
  # this line can only ever assert the sentence above it.
  # The post-launch pause runs ahead of it, as at step 4 (doing nothing when it
  # already ran before the apply), so its ordering against the deploy is
  # observable too; and with an injected status command step 5 runs as well, so
  # its verdict comes from a real run.
  if [[ -n "${ARMING_DEPLOY_CMD:-}" ]]; then
    post_launch_pause "$PAUSE_BEFORE_DEPLOY"
    "$DEPLOY_CMD" --target "$TARGET" "${DEPLOY_ARGS[@]}"
    if [[ -n "${ARMING_STATUS_CMD:-}" ]]; then
      echo "-- step 5: verify --"
      echo ""
      verify_outcome
      verify_pause_held
    fi
  fi
  if [[ "$SWITCH" == "payments" && "$STATE" == "armed" && "$TARGET" == "production" ]]; then
    echo ""
    echo "Arming does not clear the payments pause. If a post-launch disarm set it, it"
    echo "stays until cleared deliberately with:"
    echo "  scripts/payments-pause.sh --target production --resume --reason '...'"
  fi
  if [[ -z "${ARMING_STATUS_CMD:-}" ]]; then
    cr_unproved "terraform, the deploy and the host: synthetic mode stops after the values file"
  fi
  cr_finish
fi

# ── Step 3: publish it ───────────────────────────────────────────────────────
if (( FROM_STEP <= 3 )); then
  echo "-- step 3: terraform apply --"
  # Re-read the file rather than trusting what step 2 believed. Step 1 reads it
  # once at startup, and a resume with --from-step 3 never revisits step 2, so
  # an operator who aborted at the step-2 prompt and came back later would
  # otherwise publish the OLD value while every message on screen announces the
  # new one. The half-applied state that results is invisible: tfvars says one
  # thing and the running host does another, which is the failure this whole
  # script exists to prevent.
  ON_DISK="$(read_tfvars_armed "$TFVARS_PATH")"
  if [[ "$ON_DISK" != "$STATE" ]]; then
    echo "ERROR: $TFVARS_PATH declares $TFVAR_NAME = \"${ON_DISK:-<absent>}\", not \"$STATE\"." >&2
    echo "       Apply would publish the value on disk, not the one asked for here." >&2
    echo "       Re-run from step 2 to write it: --from-step 2" >&2
    exit 1
  fi
  echo ""
  echo "This publishes $TFVAR_NAME = \"$STATE\" as SSM /footbag/$TARGET/app/$SSM_SUFFIX."
  echo "Blast radius is small: the arming parameter, plus the CloudFront origin CIDR"
  echo "refresh that every apply performs. Nothing recreates the host."
  if (( POST_LAUNCH_PAUSE )); then
    echo "Production is live, so payments are PAUSED first, before the dark flag is"
    echo "published, and read back; a pause that does not take stops the run here."
  fi
  echo "The plan and its confirmation follow, from scripts/terraform-apply.sh."
  echo ""
  post_launch_pause "$PAUSE_BEFORE_APPLY"
  apply_switch
  echo ""
fi

# ── Step 4: the deploy, which has an SSH half ────────────────────────────────
if (( FROM_STEP <= 4 )); then
  echo "-- step 4: deploy --"
  echo ""
  # First, so a resume from step 4 still pauses before the deploy. A run that
  # came through step 3 paused there, and this does nothing.
  post_launch_pause "$PAUSE_BEFORE_DEPLOY"
  # SSH to the host is restricted to the operator source ranges the firewall
  # carries. A travelling workstation's address changes, and a rotation between
  # the apply and the deploy strands the deploy part-way through its remote
  # half, which is the worst moment to discover it.
  #
  # Asked of the live firewall rather than of the values file, and of the port
  # the deploy alias will actually use. The shared helper is the whole of the
  # judgement; what belongs here is what to do about its answer.
  egress_allowlist_check "$TARGET" "$SSH_ALIAS"
  printf '%s\n' "$EGRESS_DETAIL" | sed 's/^/  /'
  if [[ "$EGRESS_VERDICT" != "covered" ]]; then
    # Both "not covered" and "could not tell" refuse. Warning and carrying on when
    # the address lookup fails is the one outcome that must not happen: the
    # address a run cannot resolve is exactly the one the check exists to doubt,
    # and a typed answer is not a firewall read.
    echo ""
    if [[ "$EGRESS_VERDICT" == "unknown" ]]; then
      echo "Refused before the deploy: whether this address is on the allow-list could not be read (the reason is above)." >&2
    else
      echo "Refused before the deploy: this address is not on the allow-list the live firewall holds." >&2
    fi
    echo "Put today's address on the allow-list with" >&2
    echo "  bash scripts/authorize-operator-address.sh --target ${TARGET} \\" >&2
    echo "    --address <your-cidr> --for '<your_account>; <where>'" >&2
    echo "which appends rather than replacing, so the standing ranges survive," >&2
    echo "applies, and proves it against the live firewall. Then resume with" >&2
    echo "--from-step 4." >&2
    exit 1
  fi
  echo ""
  echo "  Running a CODE-ONLY deploy. Expect 15-25 seconds of degraded service."
  echo ""
  # The -k in DEPLOY_ARGS is load-bearing, not decoration. A bare wrapper
  # invocation states no intent for the database, so on schema drift the
  # deploy refuses and offers a rebuild that replaces the deployed database as
  # one of the choices. With -k the same drift asks for a typed APPLY to ship
  # code only, and anything else aborts with nothing deployed. Arming must
  # never be able to become a database replace, whatever is answered here.
  if ! "$DEPLOY_CMD" --target "$TARGET" "${DEPLOY_ARGS[@]}"; then
    # Read it rather than assert it. The message reports what SSM reads now,
    # never that it already declares the new value: on a --from-step 4 resume
    # the apply may never have run, and asserting it would tell the operator
    # the parameter was published when it was not.
    cr_error "the deploy failed. Resume with --from-step 4."
    read_ssm_armed
    echo "       SSM /footbag/$TARGET/app/$SSM_SUFFIX reads: ${SSM_ARMED}" >&2
    echo "       If that is not \"$STATE\", step 3 has not run; resume with --from-step 3." >&2
    exit 1
  fi
  echo ""
fi

# ── Step 5: prove it, and say what happens next ──────────────────────────────
echo "-- step 5: verify --"
echo ""
verify_outcome
verify_pause_held

if [[ "$SWITCH" == "payments" && "$STATE" == "armed" && "$TARGET" == "production" ]]; then
  echo ""
  echo "Arming does not clear the payments pause. If a post-launch disarm set it, it"
  echo "stays until cleared deliberately with:"
  echo "  scripts/payments-pause.sh --target production --resume --reason '...'"
fi

if [[ "$SWITCH" == "email" && "$STATE" == "armed" ]]; then
  echo ""
  echo "The check-email page no longer renders the verification link on screen: that"
  echo "behaviour is keyed on the mail adapter being stubbed. Anyone registering from"
  echo "now on depends on real mail arriving, so send yourself one before trusting it."
fi

if [[ "$SWITCH" == "email" && "$STATE" == "dark" ]]; then
  echo ""
  echo "Email is dark: the outbox drains into the stub sender, so mail queued now"
  echo "is marked sent and never goes out, including verification emails for"
  echo "anyone who registers meanwhile. To hold mail instead of losing it, use"
  echo "scripts/outbound-mail-pause.sh."
fi

if [[ "$SWITCH" == "url_screening" && "$STATE" == "armed" ]]; then
  echo ""
  echo "Screening is live on $TARGET now, so prove it rather than assuming it:"
  echo "submit a known-bad URL through any external-link form and confirm it is"
  echo "refused with \"This URL is not allowed.\", then submit an ordinary link and"
  echo "confirm it still saves. A key that is present but rejected by Google looks"
  echo "exactly like this step never running."
fi

if [[ "$SWITCH" == "url_screening" && "$STATE" == "dark" ]]; then
  echo ""
  echo "$TARGET no longer screens member-submitted links. Nothing on the site says"
  echo "so and no alarm fires, so treat this as a state someone has to remember to"
  echo "leave: re-arm it as soon as whatever forced this is resolved."
fi

if [[ "$SWITCH" == "reachability" && "$STATE" == "dark" ]]; then
  echo ""
  echo "$TARGET no longer probes submitted links, so every one is reported reachable."
  echo "A link to a host that has gone away is now accepted and published, and the"
  echo "first person to notice is a member following a dead link."
fi

# What reconciliation does on a dark host. The nightly pass compares only rows
# of the mode the loaded credential is in, and the stub reports test mode, so
# live-mode payments are set aside and counted on the pass's report rather than
# raised. What it still compares, against the stub's empty ledger, is test-mode
# rows (a pre-launch exercise) and rows whose mode was never recorded, and those
# can raise "missing at provider" issues.
if [[ "$SWITCH" == "payments" && "$STATE" == "dark" ]]; then
  echo ""
  echo "Reconciliation while dark: the stub reports test mode, so the nightly pass"
  echo "sets live-mode payments aside and counts them on its report rather than"
  echo "raising them. It still compares test-mode rows, and rows whose mode was never"
  echo "recorded, against the stub's empty ledger, so an issue raised on one of those"
  echo "is an artefact of disarming; check it is one of those before resolving it."
fi
cr_finish
