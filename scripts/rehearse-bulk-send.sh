#!/usr/bin/env bash
# Staged bulk send rehearsal, against the AWS mailbox simulator.
#
# PRODUCTION ONLY. Staging's email is the adapter stub, and staging's runtime
# role holds no permission to send, so a staging rehearsal would prove nothing
# but an access denial. `--target staging` is refused before anything is read,
# resolved or sent. Production keeps every gate below.
#
# WHAT THIS PROVES, AND WHAT IT DOES NOT.
#
# It proves the provider half of a staged bulk send at full volume: that the
# sender identity is accepted, that the bulk configuration set is accepted on
# every message, that the account's maximum send rate tolerates the cadence the
# outbox worker releases at, and, with the bounce and complaint scenarios, that
# feedback for those messages comes back to the platform.
#
# It does not exercise the application's drain. The batching, the priority
# between the two streams, and the feedback halt are pinned by the integration
# suite, which can drive a hundred passes in a second; repeating them here would
# be slower and prove less. What the suite cannot reach is the provider, which
# is exactly what this reaches.
#
# WHY THE SIMULATOR, AND WHY IT IS SAFE TO RUN NOW.
#
# Mail to the simulator is delivered to nobody, does not count against the daily
# sending quota, and does not affect the PROVIDER's bounce rate, complaint rate,
# or any of its deliverability metrics. The bounce address is not added to the
# suppression list. So a five hundred message rehearsal costs a few cents of
# per-message billing and no reputation at all, which is what makes it repeatable
# as often as a change warrants.
#
# IT IS NOT NEUTRAL FOR THE PLATFORM'S OWN HALT, AND THAT SURPRISES PEOPLE.
#
# The bounce and complaint scenarios drive real notifications through the feed,
# and the platform records every one of them. They therefore count in the
# numerator of the bulk feedback halt. They do NOT count in its denominator,
# because these sends go straight to the provider and never become outbox rows,
# and the halt's denominator is what the outbox sent. A rehearsal at any size can
# consequently push the observed rate over the threshold and stop the bulk stream
# for the length of the health window, while the provider's own metrics show
# nothing at all.
#
# That is survivable and self-clearing, but run the bounce and complaint
# scenarios BEFORE a real broadcast rather than during one, and if the bulk
# stream is unexpectedly halted afterwards, look here first. The success scenario
# generates no feedback and has no such effect.
#
# The addresses carry a label per message (bounce+0001@, bounce+0002@, and so
# on). Every label resolves to the same simulator mailbox, so one rehearsal gets
# as many distinct recipients as it asks for without inventing an address that
# belongs to somebody.
#
# READ THIS BEFORE EXPECTING FEEDBACK.
#
# Bounce and complaint notifications reach the platform only where the feedback
# queue exists for the target environment. Where it does not, the notification is
# published to a topic nothing is subscribed to and is dropped: the send half of
# the rehearsal still holds, the feedback half reports nothing, and that is a
# configuration state rather than a failure of the send. Check with
# scripts/verify-host-env.sh before reading anything into an empty result.
#
# A real run asks for a typed APPLY at the terminal before the first send, and
# ends with one closing report: any send SES refused, the raw probe included, is
# an error and the run exits non-zero.
#
# Test seams (CI only), announced on stderr: REHEARSE_BULK_SEND_AWS_BIN replaces
# the aws CLI; REHEARSE_BULK_SEND_TERRAFORM_BIN replaces terraform.
set -euo pipefail

TARGET=""
PROFILE=""
COUNT=50
SCENARIO="success"
BATCH=5          # Mirrors the shipped outbox_bulk_batch_limit default.
INTERVAL=30      # Mirrors the shipped outbox_poll_interval_seconds default.
DRY_RUN=0
RAW_PROBE=0
REGION="us-east-1"

usage() {
  cat >&2 <<'USAGE'
Usage: rehearse-bulk-send.sh --target production [options]

  --target production  The environment whose sender identity and configuration set
                       to use. Staging is refused: its email is the adapter stub.
  --profile <name>     AWS profile; defaults to footbag-<target>-runtime.
  --count <n>          Messages to send (default 50).
  --scenario <s>       success | bounce | complaint | mixed (default success).
                       mixed sends mostly success with one bounce and one complaint,
                       which is the shape a real list produces.
  --batch <n>          Messages released per pass (default 5, the shipped bulk cap).
  --interval <secs>    Seconds between passes (default 30, the shipped poll interval).
  --dry-run            Print the plan and the addresses; send nothing.
  --raw-probe          Also send one message through SendRawEmail with the
                       one-click unsubscribe headers, which is the call a real
                       broadcast to a member-manageable list makes. Different
                       IAM action from the simple send, so worth proving once.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)   TARGET="$2"; shift 2 ;;
    --profile)  PROFILE="$2"; shift 2 ;;
    --count)    COUNT="$2"; shift 2 ;;
    --scenario) SCENARIO="$2"; shift 2 ;;
    --batch)    BATCH="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --dry-run)  DRY_RUN=1; shift ;;
    --raw-probe) RAW_PROBE=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"

# Test seams (CI only), each announced on stderr, since a run through either
# proves nothing about the estate.
AWS_BIN="${REHEARSE_BULK_SEND_AWS_BIN:-aws}"
TERRAFORM_BIN="${REHEARSE_BULK_SEND_TERRAFORM_BIN:-terraform}"
[[ -n "${REHEARSE_BULK_SEND_AWS_BIN:-}" ]] \
  && echo "== NOTE: REHEARSE_BULK_SEND_AWS_BIN replaces the aws CLI for this run (${AWS_BIN})." >&2
[[ -n "${REHEARSE_BULK_SEND_TERRAFORM_BIN:-}" ]] \
  && echo "== NOTE: REHEARSE_BULK_SEND_TERRAFORM_BIN replaces terraform for this run (${TERRAFORM_BIN})." >&2

require_target "$TARGET" staging production || exit 2
# Staging is named rather than rejected as unknown, so the refusal says why.
if [[ "$TARGET" == "staging" ]]; then
  echo "ERROR: staging sends no real mail. Its email is the adapter stub, and its" >&2
  echo "       runtime role holds no permission to send, so this rehearsal runs" >&2
  echo "       against production only: --target production. Nothing was sent." >&2
  exit 2
fi
case "$SCENARIO" in
  success|bounce|complaint|mixed) : ;;
  *) echo "ERROR: --scenario must be success, bounce, complaint or mixed" >&2; exit 2 ;;
esac
# Bounded above as well as below. Simulator mail costs no reputation and no
# quota, but it is billed per message and it consumes the account's send rate,
# so a mistyped count is a real charge and a real throttle rather than a typo
# that stops at the first prompt. Five thousand is far beyond any rehearsal this
# platform has reason to run against a membership of a few hundred.
if ! [[ "$COUNT" =~ ^[0-9]+$ ]] || (( COUNT < 1 || COUNT > 5000 )); then
  echo "ERROR: --count must be a whole number from 1 to 5000" >&2; exit 2
fi
if ! [[ "$BATCH" =~ ^[0-9]+$ ]] || (( BATCH < 1 )); then
  echo "ERROR: --batch must be a positive whole number" >&2; exit 2
fi
# At least one second between passes. The point of the rehearsal is to prove the
# account's maximum send rate tolerates the cadence the outbox worker releases
# at; a zero interval fires every pass back to back, which measures how fast the
# provider will refuse rather than whether the real cadence holds.
if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]] || (( INTERVAL < 1 )); then
  echo "ERROR: --interval must be a whole number of seconds, at least 1" >&2; exit 2
fi

PROFILE="${PROFILE:-footbag-${TARGET}-runtime}"

# A dry run reaches nothing: no Terraform state, no credentials, no network. It
# exists to answer "what would this send, and at what cadence", which is a
# question about the arguments alone, and an operator checking that on a machine
# with no profile configured should get an answer rather than an authentication
# error. The three resolved values are named as unresolved rather than faked, so
# the plan never reads as though it had confirmed something it did not look at.
UNRESOLVED='(not resolved in a dry run)'
SENDER="$UNRESOLVED"
CONFIG_SET="$UNRESOLVED"
ARN="$UNRESOLVED"

if [[ "$DRY_RUN" -eq 0 ]]; then
  # The sender and the configuration set come from the environment's own
  # Terraform state rather than from a constant here, for the same reason the
  # smoke entry point reads them: while production sends under an interim
  # identity, a constant would prove the rehearsal against an address the
  # environment is not using.
  SENDER="$("$TERRAFORM_BIN" -chdir="terraform/${TARGET}" output -raw ses_sender_identity)" \
    || cr_die "could not read ses_sender_identity from terraform/${TARGET}"
  CONFIG_SET="$("$TERRAFORM_BIN" -chdir="terraform/${TARGET}" output -raw ses_configuration_set_bulk)" \
    || cr_die "could not read ses_configuration_set_bulk from terraform/${TARGET}"

  if [[ -z "$SENDER" || -z "$CONFIG_SET" ]]; then
    cr_die "terraform/${TARGET} did not yield a sender identity and a bulk configuration set; apply that environment before rehearsing against it"
  fi

  # Confirm the profile really resolves to the environment named, before
  # anything is sent. A rehearsal run against the wrong account bills the wrong
  # place and proves nothing about the one being launched.
  ARN="$("$AWS_BIN" sts get-caller-identity --profile "$PROFILE" --query Arn --output text)" \
    || cr_die "could not read the identity profile '$PROFILE' resolves to"
  case "$ARN" in
    *"footbag-${TARGET}"*) : ;;
    *) cr_die "profile '$PROFILE' does not resolve to a footbag-${TARGET} identity (got $ARN)" ;;
  esac
fi

# Which simulator mailbox each message goes to. The mixed scenario puts one
# bounce and one complaint into an otherwise clean run, which is the shape that
# tells an operator whether the feedback path works without making the run look
# like a disaster.
mailbox_for() {
  local index="$1"
  case "$SCENARIO" in
    success)   echo "success" ;;
    bounce)    echo "bounce" ;;
    complaint) echo "complaint" ;;
    mixed)
      if   (( index == 2 )); then echo "bounce"
      elif (( index == 3 )); then echo "complaint"
      else echo "success"; fi ;;
  esac
}

address_for() {
  printf '%s+%04d@simulator.amazonses.com' "$(mailbox_for "$1")" "$1"
}

send_one() {
  "$AWS_BIN" ses send-email \
    --from "$SENDER" \
    --destination "ToAddresses=$1" \
    --configuration-set-name "$CONFIG_SET" \
    --message 'Subject={Data="footbag staged bulk send rehearsal"},Body={Text={Data="Rehearsal traffic to the AWS mailbox simulator. Delivered to nobody."}}' \
    --region "$REGION" \
    --profile "$PROFILE" \
    --query MessageId --output text
}

# Real bulk mail to a member-manageable list carries the one-click unsubscribe
# headers, and headers force the platform onto SendRawEmail rather than the
# simple send. That is a different API action with its own IAM grant, so a
# rehearsal built only on the simple send proves nothing about the call an
# actual broadcast makes. This sends one message the same way the platform
# would, which is the cheapest way to find a missing grant before a send to
# the membership finds it instead.
send_raw_probe() {
  local address="$1"
  local raw
  raw="$(printf '%s\r\n' \
    "From: ${SENDER}" \
    "To: ${address}" \
    "Subject: footbag staged bulk send rehearsal (raw)" \
    "List-Unsubscribe: <https://example.invalid/email/unsubscribe?t=rehearsal>" \
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click" \
    "MIME-Version: 1.0" \
    "Content-Type: text/plain; charset=UTF-8" \
    "" \
    "Rehearsal traffic to the AWS mailbox simulator. Delivered to nobody.")"

  "$AWS_BIN" ses send-raw-email \
    --raw-message "Data=$(printf '%s' "$raw" | base64 -w0)" \
    --configuration-set-name "$CONFIG_SET" \
    --region "$REGION" \
    --profile "$PROFILE" \
    --query MessageId --output text
}

# message_id_ok <id>: the id has the shape SES gives one. The CLI prints None,
# with a zero exit, for a query that matched nothing, and None has that shape
# too, so it is refused by name.
message_id_ok() { [[ "$1" =~ ^[A-Za-z0-9-]+$ && "$1" != None ]]; }

PASSES=$(( (COUNT + BATCH - 1) / BATCH ))
PROJECTED=$(( PASSES > 0 ? (PASSES - 1) * INTERVAL : 0 ))

echo "Rehearsal plan"
echo "  environment       : ${TARGET}"
echo "  caller identity   : ${ARN}"
echo "  sender            : ${SENDER}"
echo "  configuration set : ${CONFIG_SET}"
echo "  scenario          : ${SCENARIO}"
echo "  messages          : ${COUNT} in ${PASSES} pass(es) of ${BATCH}, ${INTERVAL}s apart"
echo "  projected wall    : ${PROJECTED}s of pacing, plus send time"
echo ""

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "Dry run. Addresses that would be used:"
  for (( i = 1; i <= COUNT; i++ )); do
    echo "  $(address_for "$i")"
  done
  echo ""
  echo "Nothing was sent."
  exit 0
fi

# Every message is billed and consumes the account's send rate, so nothing
# goes out until the operator has read the plan above and typed the word.
echo "About to send REAL email through ${TARGET} SES as ${SENDER}:"
echo "  ${COUNT} message(s) to the mailbox simulator$( (( RAW_PROBE )) && echo ', plus one raw-MIME probe')"
if ! confirm_from_tty "Type APPLY to send: " "APPLY"; then
  cr_die "Not confirmed; nothing was sent."
fi

# Holds one send's stderr so a failure can be shown rather than swallowed.
# Removed on every exit path, including an interrupt part-way through a run,
# because a rehearsal is the kind of thing an operator stops with control-C.
SEND_ERR="$(mktemp "${TMPDIR:-/tmp}/footbag-rehearse-err.XXXXXX")"
cr_cleanup rm -f "$SEND_ERR"

STARTED_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_AT=$(date +%s)
SENT=0
FAILED=0
PASS=0

for (( i = 1; i <= COUNT; i++ )); do
  if (( (i - 1) % BATCH == 0 )); then
    PASS=$(( PASS + 1 ))
    if (( PASS > 1 )); then
      echo "  ... pausing ${INTERVAL}s before pass ${PASS}"
      sleep "$INTERVAL"
    fi
    echo "pass ${PASS}/${PASSES}"
  fi

  ADDRESS="$(address_for "$i")"
  # The provider's error is the finding, so it is shown rather than discarded.
  # Sent to a temp file because the value of this call is its stdout: a throttle,
  # an unverified sender, a rejected configuration set and an authorisation
  # failure all arrive here and are the exact things the rehearsal exists to
  # surface, and "SEND FAILED" alone cannot tell them apart.
  # The message id is the proof SES took the message: the CLI exits zero and
  # prints None when its query matched nothing, so the exit alone proves nothing.
  SEND_RC=0
  MESSAGE_ID="$(send_one "$ADDRESS" 2>"$SEND_ERR")" || SEND_RC=$?
  if (( SEND_RC == 0 )) && message_id_ok "$MESSAGE_ID"; then
    SENT=$(( SENT + 1 ))
    echo "  ${ADDRESS}  ${MESSAGE_ID}"
  elif (( SEND_RC == 0 )); then
    FAILED=$(( FAILED + 1 ))
    echo "  ${ADDRESS}  NO MESSAGE ID" >&2
    cr_error "SES returned no message id for the send to ${ADDRESS} (got '${MESSAGE_ID}')"
  else
    FAILED=$(( FAILED + 1 ))
    # Worth continuing rather than aborting: a throttle partway through is one
    # of the things the rehearsal exists to discover, and the count of what got
    # through is the finding. Each failure is still an error of the run.
    echo "  ${ADDRESS}  SEND FAILED" >&2
    sed 's/^/    /' "$SEND_ERR" >&2
    cr_error "SES refused the send to ${ADDRESS}: $(tail -n 1 "$SEND_ERR")"
  fi
done

RAW_RESULT=""
if [[ "$RAW_PROBE" -eq 1 ]]; then
  echo ""
  echo "raw-MIME probe (SendRawEmail, with one-click unsubscribe headers)"
  RAW_RC=0
  RAW_ID="$(send_raw_probe "success+raw@simulator.amazonses.com" 2>"$SEND_ERR")" || RAW_RC=$?
  if (( RAW_RC == 0 )) && message_id_ok "$RAW_ID"; then
    RAW_RESULT="sent, MessageId ${RAW_ID}"
    echo "  success+raw@simulator.amazonses.com  ${RAW_ID}"
  elif (( RAW_RC == 0 )); then
    RAW_RESULT="FAILED"
    echo "  SendRawEmail returned no message id" >&2
    cr_error "SES returned no message id for the raw-MIME probe (got '${RAW_ID}')"
  else
    RAW_RESULT="FAILED"
    echo "  SendRawEmail FAILED. The simple sends above may all have succeeded:" >&2
    echo "  ses:SendRawEmail is a separate IAM action, and bulk mail to a" >&2
    echo "  member-manageable list takes this path, not the simple one." >&2
    sed 's/^/    /' "$SEND_ERR" >&2
    cr_error "SES refused the raw-MIME probe (SendRawEmail): $(tail -n 1 "$SEND_ERR")"
  fi
fi

ELAPSED=$(( $(date +%s) - STARTED_AT ))

echo ""
echo "Rehearsal result"
echo "  started           : ${STARTED_ISO}"
echo "  sent              : ${SENT}"
echo "  failed            : ${FAILED}"
echo "  elapsed           : ${ELAPSED}s"
if (( ELAPSED > 0 )); then
  echo "  observed rate     : $(( SENT * 60 / ELAPSED )) messages/minute"
fi
if [[ -n "$RAW_RESULT" ]]; then
  echo "  raw-MIME probe    : ${RAW_RESULT}"
fi
echo ""

if [[ "$SCENARIO" != "success" ]]; then
  cat <<'FEEDBACK'
Feedback check, a few minutes from now:

  Simulator addresses match no member, so the platform writes no audit row
  for them. Read the feedback events it recorded instead:

    bash scripts/host-diagnostics.sh --target production \
      ses-bounces --since <the start time printed above>

  An empty result means the feedback queue is not wired or the worker is not
  polling it. Check which before treating it as a defect.
FEEDBACK
fi

if (( FAILED == 0 )); then
  cr_proved "SES accepted all ${SENT} simulator send(s) as ${SENDER} through ${CONFIG_SET}"
fi
if [[ "$RAW_RESULT" == sent* ]]; then
  cr_proved "SES accepted the raw-MIME probe with the one-click unsubscribe headers"
fi
[[ "$SCENARIO" != "success" ]] \
  && cr_unproved "the feedback for this run: read it with the check above once it has had a few minutes"
cr_finish
