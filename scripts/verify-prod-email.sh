#!/usr/bin/env bash
# Production email send-path validation. Sends through live SES to the AWS
# mailbox simulator (reputation-safe: the success simulator address never bounces
# and is not a real recipient) and proves each send by the MessageId SES returns,
# and signing by the identity's DKIM status.
#
# --inbox <address> also sends one message to that address, proved like every
# other send by the MessageId SES returns.
# A real --inbox can be any address: with production access on the account, SES
# does not require the recipient to be a verified identity.
#
# With --outbox, additionally runs the outbox leg (validation gate G10) on the
# production host, footbag-production, which confirms it is production first:
# the outbox send-path smoke executes inside the web container on the host,
# enqueueing through the application path and watching the worker drain the
# row to live SES, which the two direct `aws ses send-email` legs above cannot
# prove. Needs the production host sudo password, asked for once at the
# terminal or handed on by a calling run (scripts/lib/operator-credential.sh),
# and sent to the host per the wire pattern in scripts/lib/host-env-remote.sh.
#
# With --suppression-proof, also proves hard-bounce suppression in the
# application: a disposable member on a fresh labelled bounce-simulator address
# is created and onboarded on the host, a bounce is sent to it directly through
# SES, and the host then reads the member's email status, its subscription rows
# and the audit entry naming it, proves the next routine send to it is withheld,
# and deletes the member. Needs the host sudo password, as --outbox does.
#
# With --bounce-probe, also sends to the bounce simulator and reads the host's
# bounce feed for the probe's own record. That read takes the host sudo
# password too, so it is asked for once and handed to each read.
#
# With --dmarc-alignment, sends nothing and asks nothing: it reads whether mail
# from the sender passes DMARC, from SES and the published policy rather than
# from a received message. The sender must be authorised through the domain
# identity (after the sender cutover), that identity's DKIM must read SUCCESS
# with signing on, and _dmarc.<domain> must serve exactly one record with a
# policy, read from 8.8.8.8. A healthy custom bounce domain under the same
# domain is reported as SPF alignment too. Test seam: FOOTBAG_DIG_BIN replaces
# dig, announced on stderr.
#
# Production is reached only as the shared footbag account, whose sudo password
# is never filed: the run asks for it once at the terminal.
#
#   bash scripts/verify-prod-email.sh \
#       --profile <p> --read-profile <operator-profile> \
#       --outbox --inbox <addr>
#
# Two principals, each doing one job. --profile is the principal production
# sends as, the runtime role, and every send goes through it, because a send
# through it is what proves the role may send. That role may only send, so it
# cannot read an identity. --read-profile names a principal that can, the
# operator, and every identity read goes through it: whether the sender is
# verified, and the custom bounce domain's state. It must resolve to the same
# account as --profile, so the identity it reads is the one mail is sent through.
#
# This sends REAL email via the production SES identity. It refuses to run
# without an explicit production profile, and before the first send it states
# what it is about to send and asks for a typed APPLY on the terminal. --yes
# answers that prompt in advance; it exists for the pre-cutover checklist, which
# captures this script's output and so takes the typed APPLY itself first.
#
# It ends with one closing report on stderr listing every problem the run met,
# and exits non-zero when any is an error; stdout carries the run's own lines.
set -euo pipefail

# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"
# confirm_from_tty and the host wire. Sourced before the flags are parsed,
# because the library assigns the accept-without-asking flag and --yes sets it.
# shellcheck source=lib/host-env-remote.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/host-env-remote.sh"

# The sender production is configured to send as, read from the production
# tree's ses_sender_identity output unless --sender names another. It is not the
# canonical address by default: until the sender moves onto the domain identity,
# production sends under an interim address, and a check sending under any other
# address proves nothing about the running configuration. An output that cannot
# be read is refused rather than replaced with a guess.
SENDER=""
REGION="us-east-1"             # SES identity region
SIMULATOR="success@simulator.amazonses.com"
BOUNCE_SIMULATOR="bounce@simulator.amazonses.com"
INBOX=""
PROFILE=""
READ_PROFILE=""
BOUNCE_PROBE=0
DMARC_ALIGNMENT=0
SUPPRESSION_PROOF=0
OUTBOX=0
OUTBOX_TIMEOUT_SECONDS=""
# This script validates production and nothing else, so its host is production's
# own alias rather than an argument a run could point somewhere else.
HOST_ALIAS="footbag-production"

usage() {
  echo "Usage: $0 --profile <aws-profile> --read-profile <aws-profile> [--sender <address>] [--inbox <address>] [--bounce-probe] [--outbox [--outbox-timeout-seconds <n>]] [--suppression-proof] [--yes]" >&2
  echo "       $0 --profile <aws-profile> --read-profile <aws-profile> --dmarc-alignment" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --read-profile) READ_PROFILE="$2"; shift 2 ;;
    --sender) SENDER="$2"; shift 2 ;;
    --inbox) INBOX="$2"; shift 2 ;;
    --yes) ASSUME_YES="yes"; shift ;;
    --bounce-probe) BOUNCE_PROBE=1; shift ;;
    --outbox) OUTBOX=1; shift ;;
    --outbox-timeout-seconds) OUTBOX_TIMEOUT_SECONDS="$2"; shift 2 ;;
    --dmarc-alignment) DMARC_ALIGNMENT=1; shift ;;
    --suppression-proof) SUPPRESSION_PROOF=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

# The inbox and suppression legs change production's mail state, so --yes,
# which would answer their typed APPLY in advance, is refused there. The outbox
# leg keeps it: the pre-cutover checklist runs it behind its own typed APPLY.
if [[ "$ASSUME_YES" == "yes" ]] && { [[ -n "$INBOX" ]] || (( SUPPRESSION_PROOF )); }; then
  echo "ERROR: --yes does not carry a production change; it asks at the terminal every time." >&2
  exit 2
fi

if [[ -z "$PROFILE" ]]; then
  echo "ERROR: --profile <production-runtime-profile> is required" >&2; exit 2
fi
if [[ -z "$READ_PROFILE" ]]; then
  echo "ERROR: --read-profile <operator-profile> is required: the send profile cannot read an SES identity" >&2; exit 2
fi
# The alignment read sends nothing, so it takes none of the sending legs: a run
# that asked for both would read as a send nobody confirmed.
if (( DMARC_ALIGNMENT )) && { (( OUTBOX || BOUNCE_PROBE || SUPPRESSION_PROOF )) || [[ -n "$INBOX" ]]; }; then
  echo "ERROR: --dmarc-alignment sends nothing and takes no --outbox, --bounce-probe, --suppression-proof or --inbox" >&2; exit 2
fi

if [[ -z "$SENDER" ]]; then
  # shellcheck source=lib/terraform-output.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/terraform-output.sh"
  PROD_TF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/terraform/production"
  if ! tf_output_read "$PROD_TF_DIR" ses_sender_identity || [[ -z "$TF_OUTPUT_VALUE" ]]; then
    echo "ERROR: could not read the sender production sends as (the ses_sender_identity output)." >&2
    tf_output_explain "$PROD_TF_DIR" ses_sender_identity
    echo "       Or name it explicitly with --sender <address>." >&2
    exit 2
  fi
  SENDER="$TF_OUTPUT_VALUE"
fi
echo "Sender: $SENDER"

# The outbox leg opens a privileged remote session, and the bounce probe reads
# the host's feed, so the host password is settled before anything else runs:
# a failure here should cost nothing.
if (( OUTBOX || SUPPRESSION_PROOF || BOUNCE_PROBE )); then
  require_operator_stdin "scripts/verify-prod-email.sh --profile <p> --outbox" \
    "$HOST_ALIAS" production || exit 2
fi
if (( OUTBOX || SUPPRESSION_PROOF )); then
  require_ssh_alias "$HOST_ALIAS" || exit 2
  require_host_is "$HOST_ALIAS" production || exit 2
fi

# Confirm the profile resolves to a production identity before sending anything.
ARN=$(aws sts get-caller-identity --profile "$PROFILE" --query Arn --output text)
echo "Caller identity: $ARN"
case "$ARN" in
  *footbag-production*) : ;;
  *) echo "ERROR: profile '$PROFILE' does not resolve to a footbag-production identity (got $ARN)" >&2; exit 1 ;;
esac

# The read principal, proved rather than trusted from its profile's name: an
# identity read in another account would describe some other sender entirely.
READ_ARN=$(aws sts get-caller-identity --profile "$READ_PROFILE" --query Arn --output text)
echo "Read identity: $READ_ARN"
if [[ "$(cut -d: -f5 <<< "$READ_ARN")" != "$(cut -d: -f5 <<< "$ARN")" ]]; then
  cr_die "read profile '$READ_PROFILE' resolves to $READ_ARN, which is not in the account the send profile is in ($ARN)"
fi

send_one() {
  aws ses send-email \
    --from "$SENDER" \
    --destination "ToAddresses=$1" \
    --message 'Subject={Data="footbag production email validation"},Body={Text={Data="Production SES send-path validation. Safe to ignore."}}' \
    --region "$REGION" \
    --profile "$PROFILE" \
    --query MessageId --output text
}

# send_proved <address> <what>: sends one message and sets SENT_ID to the
# MessageId SES returned. A refused send ends the run there, claiming nothing:
# the id is the proof, so a send without one proves nothing.
# The id is read from stdout alone, as identity_read reads its answers, so a
# warning the CLI prints beside it is never taken for it; stderr is kept to name
# the refusal.
SENT_ID=""
SEND_ERR="$(mktemp)"
cr_cleanup rm -f "$SEND_ERR"
send_proved() {
  local id
  # "None" is what the CLI prints, exiting 0, when the query matched nothing.
  if ! id="$(send_one "$1" 2>"$SEND_ERR")" || [[ ! "$id" =~ ^[A-Za-z0-9-]+$ || "$id" == None ]]; then
    cr_die "SES refused the send to $2: $(tail -n 1 "$SEND_ERR")"
  fi
  echo "  MessageId: ${id}"
  SENT_ID="$id"
}

# Fail before sending rather than after: SES refuses an unverified sender with
# an error that reads like a permissions problem, and the operator is left
# guessing which of the two it is.
#
# Every identity read goes through the read principal: reading an identity is
# not a call the application makes, so the runtime role does not carry it.
#
# identity_read <identity> <query>
# Prints the answer and returns 0, or prints the CLI's last error line and
# returns 1. The answer is taken from stdout alone, because a warning the CLI
# prints on stderr beside a successful answer would otherwise be compared as the
# status; the error text comes from reading again, answer discarded.
identity_read() {
  local call=(aws sesv2 get-email-identity --email-identity "$1" --region "$REGION"
    --profile "$READ_PROFILE" --query "$2" --output text)
  local answer
  if answer="$("${call[@]}" 2>/dev/null)"; then
    printf '%s' "$answer"
    return 0
  fi
  "${call[@]}" 2>&1 >/dev/null | tail -n 1
  return 1
}

# Which identity to read. An address verified on its own is its own identity; an
# address at a verified domain has none, and SES authorises it through the
# domain's. The canonical sender is the second kind, so reading the address
# alone would report it missing on the day it starts working. Only a read that
# SES answers "not found" moves to the domain; any other failure stays on the
# address and is reported by the read below.
IDENTITY="$SENDER"
if ! identity_said="$(identity_read "$SENDER" IdentityType)"; then
  if grep -qi 'NotFoundException' <<< "$identity_said"; then
    IDENTITY="${SENDER#*@}"
  fi
fi

if ! SENDER_STATUS="$(identity_read "$IDENTITY" VerifiedForSendingStatus)"; then
  cr_die "could not read the verification status of '$SENDER' through identity '$IDENTITY' as $READ_ARN: $SENDER_STATUS"
fi
if [[ "$SENDER_STATUS" != "True" && "$SENDER_STATUS" != "true" ]]; then
  cr_die "sender '$SENDER' is not verified for sending in $REGION through identity '$IDENTITY' (status: $SENDER_STATUS). Verify it, or pass --sender with the identity production is configured to send from."
fi
if [[ "$IDENTITY" == "$SENDER" ]]; then
  echo "Sender identity: $SENDER (verified)"
else
  echo "Sender identity: $SENDER (verified through the $IDENTITY domain identity)"
fi

# The custom bounce domain degrades silently by design, which is why it is read
# here rather than trusted. The failure behaviour is left at its default, so if
# SES cannot read the bounce domain's MX record it falls back to its own envelope
# sender instead of refusing the send. That keeps mail flowing on a bad day,
# which is the right failure for this site, but it drops the domain's
# authentication to signature alignment alone and nothing bounces, alarms or
# logs. A setup stuck at Pending or Failed is therefore invisible everywhere
# except here. SES reports state changes to the address on the AWS account, which
# is a maintainer's mailbox rather than the operational channel.
#
# Which side of mail day a run is on is read from SES itself: the mail-day apply
# is what configures the bounce domain on the identity, together with its
# records, so a bounce domain SES holds means the records are applied. Before
# that there is nothing to judge, and the expected absence is not reported as a
# problem. After it, anything but a healthy state is an error, because the
# freeze-day run of this check is what launch waits on to prove alignment, and a
# domain SES has not yet found (Pending) aligns no better than a failed one. The
# send legs below still run, so the report also says whether sending works. An
# unreadable identity is an error at any time: a failed read is never "not
# configured", since that would pass a mail-day run that proved nothing.
if ! MAIL_FROM="$(identity_read "$IDENTITY" 'MailFromAttributes.[MailFromDomain,MailFromDomainStatus]')"; then
  echo "Custom bounce domain: status could not be read"
  cr_error "the custom bounce domain on identity '$IDENTITY' could not be read as $READ_ARN, so whether mail aligns is not known: $MAIL_FROM"
else
  read -r MAIL_FROM_DOMAIN MAIL_FROM_STATUS <<< "$MAIL_FROM"
  case "${MAIL_FROM_DOMAIN}:${MAIL_FROM_STATUS}" in
    None:*|:*)
      echo "Custom bounce domain: not configured (SES uses its own envelope sender)"
      echo "  Expected before mail day; the mail-day apply configures it."
      ;;
    *:SUCCESS)
      echo "Custom bounce domain: healthy (aligned return path in use)"
      cr_proved "the custom bounce domain ${MAIL_FROM_DOMAIN} is healthy: SES sends with the aligned return path"
      ;;
    *)
      echo "Custom bounce domain: ${MAIL_FROM_STATUS} -- NOT healthy"
      echo "  SES is falling back to its own envelope sender, so mail still goes"
      echo "  out but cannot align on the sender-policy route. Check the bounce"
      echo "  domain's MX record: SES requires exactly one, and several make the"
      echo "  setup fail. SES retries detection for 72 hours before giving up."
      cr_error "the custom bounce domain ${MAIL_FROM_DOMAIN} reads ${MAIL_FROM_STATUS}, not SUCCESS, so mail goes out unaligned; re-run once SES has found its MX record"
      ;;
  esac
fi

# Whether mail is signed is read from the identity, not from a message's
# headers. Easy DKIM signs every message from an identity whose status reads
# SUCCESS with signing on. A sender verified as its own address identity, as
# production's is until the sender cutover, is signed by SES for amazonses.com,
# which is correct for that identity; once the sender has no identity of its own
# it is sent through the domain's, and that domain must sign.
if [[ "$IDENTITY" == "$SENDER" ]]; then
  echo "DKIM signing: SES signs for amazonses.com until the sender moves onto the domain identity"
  cr_unproved "signing for footbag.org: ${SENDER} is still its own address identity, which SES signs for amazonses.com"
elif ! DKIM="$(identity_read "$IDENTITY" 'DkimAttributes.[Status,SigningEnabled]')"; then
  cr_error "the DKIM status of identity '$IDENTITY' could not be read as $READ_ARN, so whether mail is signed is not known: $DKIM"
else
  read -r DKIM_STATUS DKIM_SIGNING <<< "$DKIM"
  DKIM_SIGNS="off"
  [[ "$DKIM_SIGNING" == "True" || "$DKIM_SIGNING" == "true" ]] && DKIM_SIGNS="on"
  if [[ "$DKIM_STATUS" == "SUCCESS" && "$DKIM_SIGNS" == "on" ]]; then
    echo "DKIM signing: ${IDENTITY} signs every message (Easy DKIM SUCCESS, signing on)"
    cr_proved "${IDENTITY} signs every message from ${SENDER}: Easy DKIM SUCCESS, signing on"
    DKIM_SIGNS_DOMAIN=1
  else
    cr_error "DKIM on identity '${IDENTITY}' reads ${DKIM_STATUS}, signing ${DKIM_SIGNS}, so mail from it is not signed for the domain"
  fi
fi

# DMARC alignment, read from SES and the published policy rather than from a
# received message. A message passes DMARC when the domain in its From line
# matches the domain of a passing DKIM signature (or of a passing SPF check on
# the envelope sender), and the domain publishes a DMARC record. Easy DKIM on a
# domain identity signs with that domain, so a sender authorised only through
# the domain identity, with that identity's DKIM at SUCCESS and signing on, sends
# mail whose signature aligns with its From line. The healthy custom bounce
# domain above is the second, SPF route; it aligns when it sits under the same
# domain. Everything here is a read: this mode sends nothing.
if (( DMARC_ALIGNMENT )); then
  FROM_DOMAIN="${SENDER#*@}"
  echo ""
  echo "DMARC alignment for mail from ${SENDER}:"
  if [[ "$IDENTITY" == "$SENDER" ]]; then
    cr_error "${SENDER} is still its own address identity, so SES signs its mail for amazonses.com, which cannot align with ${FROM_DOMAIN}; run this after the sender moves onto the domain identity"
  elif [[ "$IDENTITY" != "$FROM_DOMAIN" ]]; then
    cr_error "${SENDER} is sent through identity ${IDENTITY}, not ${FROM_DOMAIN}, so its signature does not align with its From line"
  elif (( ${DKIM_SIGNS_DOMAIN:-0} )); then
    echo "  DKIM: aligned (signed for ${FROM_DOMAIN}, the From domain)"
    cr_proved "mail from ${SENDER} carries a DKIM signature for ${FROM_DOMAIN}, aligned with its From line"
  fi
  case "${MAIL_FROM_DOMAIN:-}:${MAIL_FROM_STATUS:-}" in
    *.${FROM_DOMAIN}:SUCCESS)
      echo "  SPF: aligned (envelope sender ${MAIL_FROM_DOMAIN})"
      cr_proved "the envelope sender ${MAIL_FROM_DOMAIN} sits under ${FROM_DOMAIN}, so SPF aligns as well"
      ;;
    *:SUCCESS)
      cr_error "the custom bounce domain ${MAIL_FROM_DOMAIN} is not under ${FROM_DOMAIN}, so SPF cannot align with the From line"
      ;;
    *)
      echo "  SPF: not aligned (no healthy custom bounce domain); DKIM alone decides"
      cr_unproved "SPF alignment: no healthy custom bounce domain under ${FROM_DOMAIN}"
      ;;
  esac
  # The policy a receiver reads, from a public resolver rather than the zone's
  # own servers: what matters is what the world is served.
  DIG_BIN="${FOOTBAG_DIG_BIN:-dig}"
  [[ -n "${FOOTBAG_DIG_BIN:-}" ]] \
    && echo "NOTE: using a stand-in for dig; this run proves nothing about the zone." >&2
  DMARC_RC=0
  DMARC_TXT="$("$DIG_BIN" +short +tries=3 +time=3 @8.8.8.8 "_dmarc.${FROM_DOMAIN}" TXT 2>&1)" || DMARC_RC=$?
  DMARC_TXT="$(tr -d '"' <<< "$DMARC_TXT")"
  DMARC_RECORDS="$(grep -c '^v=DMARC1' <<< "$DMARC_TXT" || [[ $? == 1 ]])"
  if (( DMARC_RC != 0 )); then
    cr_error "the DMARC record for ${FROM_DOMAIN} could not be read from 8.8.8.8: $(tail -n 1 <<< "$DMARC_TXT")"
  elif [[ "$DMARC_RECORDS" != "1" ]]; then
    cr_error "_dmarc.${FROM_DOMAIN} serves ${DMARC_RECORDS} DMARC records from 8.8.8.8; receivers apply none unless there is exactly one"
  elif ! grep -Eq '^v=DMARC1;.*\bp=(none|quarantine|reject)\b' <<< "$DMARC_TXT"; then
    cr_error "_dmarc.${FROM_DOMAIN} carries no valid policy: $(grep '^v=DMARC1' <<< "$DMARC_TXT")"
  else
    echo "  Policy: $(grep '^v=DMARC1' <<< "$DMARC_TXT")"
    cr_proved "_dmarc.${FROM_DOMAIN} publishes one DMARC record with a policy"
  fi
  cr_finish
fi

# Every check that sends nothing has passed; everything below sends real mail
# through the production identity, so this is where the operator confirms it.
echo ""
echo "About to send REAL email through production SES as ${SENDER}:"
echo "  to the mailbox simulator (${SIMULATOR})"
[[ -n "$INBOX" ]] && echo "  to the inbox ${INBOX}"
(( OUTBOX )) && echo "  through the outbox on ${HOST_ALIAS}, to ${SIMULATOR}"
(( BOUNCE_PROBE )) && echo "  to the bounce simulator (${BOUNCE_SIMULATOR})"
(( SUPPRESSION_PROOF )) && echo "  to a labelled bounce simulator address held by a disposable member it creates on ${HOST_ALIAS}, then deletes"
if ! confirm_from_tty "Type APPLY to send: " "APPLY"; then
  cr_die "Not confirmed; nothing was sent."
fi

echo "Sending to mailbox simulator ($SIMULATOR)..."
send_proved "$SIMULATOR" "the mailbox simulator"
cr_proved "a send as ${SENDER} through ${ARN} to the mailbox simulator was accepted as MessageId ${SENT_ID}"

if [[ -n "$INBOX" ]]; then
  echo "Sending to ${INBOX}..."
  send_proved "$INBOX" "$INBOX"
  cr_proved "a send to ${INBOX} was accepted as MessageId ${SENT_ID}"
fi

if (( OUTBOX )); then
  # Outbox leg (validation gate G10): enqueue through the application path on
  # the host and watch the worker drain the row to live SES. The recipient is
  # the success simulator, which proves the chain with no mailbox to read; the
  # smoke reports the MessageId SES returned for the row.
  OUTBOX_TO="$SIMULATOR"
  OUTBOX_REMOTE_HALF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/internal/outbox-smoke-remote.sh"
  if [[ ! -r "$OUTBOX_REMOTE_HALF" ]]; then
    cr_die "missing remote half: $OUTBOX_REMOTE_HALF"
  fi
  require_host_ssh_opts || exit 1
  echo "Running the outbox send-path smoke on ${HOST_ALIAS} (to ${OUTBOX_TO})..."
  # The stream carries the sudo password, so the session runs marked: only lines
  # the half marks are ever written down.
  outbox_session() {
    {
      printf '%s\n' "$SUDO_PASS"
      printf 'SMOKE_TO=%q\n' "$OUTBOX_TO"
      printf 'SMOKE_TIMEOUT_SECONDS=%q\n' "$OUTBOX_TIMEOUT_SECONDS"
      cat "$OUTBOX_REMOTE_HALF"
    } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$HOST_ALIAS" 'sudo -k -S -p "" bash'
  }
  if ! cr_run_marked "the outbox send-path smoke on ${HOST_ALIAS} (its GATE: line names where the row stopped)" -- outbox_session; then
    exit 1
  fi
  cr_proved "a row enqueued through the application on ${HOST_ALIAS} was drained by the worker to live SES"
fi

if [[ "$BOUNCE_PROBE" -eq 1 ]]; then
  # Synthetic feedback-loop validation: the bounce simulator generates a
  # reputation-safe permanent bounce, which flows SES -> SNS -> the feedback
  # queue the worker polls. The simulator address matches no member row, so the
  # app records the notification's ses_events claim row and nothing else: no
  # member state changes, and no audit entry, since the audit log keeps nothing
  # about an address no member holds. Nothing arrives at all where the
  # environment's feedback queue has not been brought up: the notification is
  # published to a topic with no subscriber and dropped.
  probe_sent="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Sending to bounce simulator ($BOUNCE_SIMULATOR)..."
  send_proved "$BOUNCE_SIMULATOR" "the bounce simulator"
  probe_id="$SENT_ID"
  cr_proved "a send to the bounce simulator was accepted as MessageId ${probe_id}"
  # The feed's own record of this probe, matched by the MessageId SES returned,
  # read on the host for up to five minutes: the bounce comes back through SES,
  # the topic and the feedback queue, which takes a minute or two. Each read is
  # handed the password this run already holds, so it asks nothing again.
  DIAGNOSTICS="${VERIFY_PROD_EMAIL_HOST_DIAGNOSTICS:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/host-diagnostics.sh}"
  [[ -n "${VERIFY_PROD_EMAIL_HOST_DIAGNOSTICS:-}" ]] && echo "NOTE: the bounce feed is read through a stand-in (${DIAGNOSTICS}); this run proves nothing about the host." >&2
  BOUNCE_WAIT_SECS="${VERIFY_PROD_EMAIL_BOUNCE_WAIT_SECS:-300}"
  POLL_SECS="${VERIFY_PROD_EMAIL_POLL_SECS:-30}"
  [[ -n "${VERIFY_PROD_EMAIL_BOUNCE_WAIT_SECS:-}${VERIFY_PROD_EMAIL_POLL_SECS:-}" ]] \
    && echo "NOTE: the bounce feed is read for ${BOUNCE_WAIT_SECS}s, every ${POLL_SECS}s (test seam)." >&2
  echo "Reading the bounce feed for the probe, for up to five minutes..."
  # Each read only decides whether to read again, so its own report goes to a
  # private file: a "not yet" on an early read is no problem of this run, and a
  # failed read is listed below with its reason. Its one-line summary of that
  # report is not the reason, so it is passed over when quoting one.
  feed_report="$(mktemp "$(_cr_tmp)/bounce-feed-report.XXXXXX")"
  deadline=$(( SECONDS + BOUNCE_WAIT_SECS ))
  while :; do
    feed_rc=0
    : > "$feed_report"
    feed="$(FOOTBAG_CR_REPORT_TO="$feed_report" FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$DIAGNOSTICS" \
      --target production ses-bounces --since "$probe_sent" < <(printf '%s\n' "$SUDO_PASS") 2>&1)" || feed_rc=$?
    if (( feed_rc == 0 )) && grep -qE "mail=${probe_id}( |$)" <<< "$feed"; then
      cr_proved "the bounce feed recorded the probe (MessageId ${probe_id})"
      break
    fi
    if (( feed_rc != 0 && feed_rc != 3 )); then
      feed_reason="$(grep -v -e '^[[:space:]]*$' -e '^==== host-diagnostics\.sh: ' <<< "$feed" | tail -n 1 || [[ $? == 1 ]])"
      cr_error "the bounce feed could not be read (exit ${feed_rc}): ${feed_reason}"
      break
    fi
    if (( SECONDS >= deadline )); then
      cr_error "the bounce feed recorded no bounce within 5 minutes of the probe"
      break
    fi
    sleep "$POLL_SECS"
  done
fi

if (( SUPPRESSION_PROOF )); then
  # Hard-bounce suppression in the application, not just the feed. The bounce
  # probe above proves notifications arrive; it cannot show suppression, which is
  # a write against a member, because the simulator address matches nobody. So
  # a disposable member is given a labelled simulator address (a fresh label per
  # run, since an address already bounced writes nothing new), registered and
  # onboarded through the application's own entries and subscribed to a list.
  # A bounce is then sent to that address directly through SES, since the
  # outbox sends through the adapter stub while email is dark, and the check
  # reads the three writes the feedback path makes (the member's email status,
  # the subscription rows, the audit entry naming the member), proves the next
  # routine send to the member is withheld, and deletes the member through the
  # account-deletion service. Each half runs in the web container on the host.
  PROOF_LABEL="suppression-proof-$(date -u +%Y%m%d%H%M%S)-$(( RANDOM % 9000 + 1000 ))"
  PROOF_ADDRESS="bounce+${PROOF_LABEL}@simulator.amazonses.com"
  PROOF_REMOTE_HALF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/internal/suppression-proof-remote.sh"
  PROOF_REPORT_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report-remote.sh"
  [[ -r "$PROOF_REMOTE_HALF" ]] || cr_die "missing remote half: $PROOF_REMOTE_HALF"
  [[ -r "$PROOF_REPORT_LIB" ]] || cr_die "missing remote report library: $PROOF_REPORT_LIB"
  require_host_ssh_opts || exit 1
  proof_session() {
    {
      printf '%s\n' "$SUDO_PASS"
      printf 'PROOF_PHASE=%q\n' "$1"
      printf 'PROOF_ADDRESS=%q\n' "$PROOF_ADDRESS"
      cat "$PROOF_REPORT_LIB" "$PROOF_REMOTE_HALF"
    } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$HOST_ALIAS" 'sudo -k -S -p "" bash'
  }
  # The member must never outlive the run. The check deletes it on every
  # outcome it reaches, but a run can stop before the check finishes: SES
  # refusing the bounce, an interrupt, a session that never connects, or a
  # setup cut off part way. So the deletion is registered before setup starts,
  # and runs at exit unless the check passed, which it does only once it has
  # deleted the member. Deleting an address that holds no account, or one
  # already deleted, passes, so running it after a setup that made nothing
  # costs one session and changes nothing. The registered command names only
  # this function; the password stays in the variable the session reads.
  PROOF_DELETED=0
  proof_cleanup() {
    (( PROOF_DELETED )) && return 0
    echo "Deleting the disposable member at ${PROOF_ADDRESS} on ${HOST_ALIAS}, since the check did not..."
    # A failed deletion is listed as an error by cr_run_marked itself, which
    # fails the run; returning non-zero here would list it a second time.
    cr_run_marked "the disposable member's deletion on ${HOST_ALIAS} (its GATE: line says what was deleted)" -- proof_session delete \
      || return 0
  }
  cr_cleanup proof_cleanup
  echo "Creating the disposable member at ${PROOF_ADDRESS} on ${HOST_ALIAS}..."
  if ! cr_run_marked "the suppression proof's member setup on ${HOST_ALIAS} (its GATE: line says what was made)" -- proof_session setup; then
    exit 1
  fi
  echo "Sending the bounce to ${PROOF_ADDRESS}..."
  send_proved "$PROOF_ADDRESS" "the disposable member's bounce address"
  cr_proved "a bounce to the disposable member's address was accepted as MessageId ${SENT_ID}"
  echo "Reading the member's suppression on ${HOST_ALIAS}, for up to five minutes..."
  if ! cr_run_marked "the suppression check on ${HOST_ALIAS} (its GATE: lines name each write read)" -- proof_session check; then
    exit 1
  fi
  PROOF_DELETED=1
  cr_proved "a hard bounce marked the member bounced, its subscriptions bounced and wrote the audit entry naming it, and the next routine send to it was withheld"
fi

cat <<'EOF'

Manual confirmation checklist:
  1. An email-gated production page (e.g. /register/check-email after a real
     registration) renders the standard "check your email" copy with NO in-page
     preview card. The preview card is a development and staging affordance
     only; production must never render it.
  2. Bounce and complaint suppression wiring: --bounce-probe proves the full
     SES -> SNS -> feedback-queue loop with a reputation-safe synthetic bounce.
EOF
cr_finish
