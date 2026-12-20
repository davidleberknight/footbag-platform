#!/usr/bin/env bash
# install-cwagent-staging.sh
#
# MODEL PATTERN: DO NOT FOLD INTO deploy_to_aws.sh.
# This script is the canonical reference for the production-environment
# CloudWatch Agent installer (install-cwagent-production.sh). Operators
# changing either should keep this layout and substitute production-specific values:
# the IAM publisher username, the SSH alias, the SSM parameter scope, and the
# remote-half body. The wire-level pattern (stdin-piped sudo password +
# cat-piped remote-half + variable assignments emitted via printf) is
# argv-leak-safe: password and secrets travel only in unnamed kernel pipes
# (stdin), never in process argv where `ps -ef` readers could capture them.
# Preserve this pattern verbatim.
#
# `sudo -k` invalidates any cached sudo timestamp before the password is read.
# Without it, a host where the operator had recently used sudo would have sudo
# consume no stdin line at all, and the password would fall through to whatever
# reads stdin next: into bash as a command here, or into the target file where
# the consumer writes one. That fall-through is the leak the credential rules
# name; -k closes it rather than depending on the timestamp having expired.
#
# Installs and configures the Amazon CloudWatch Agent on the staging
# Lightsail host. A bare re-run on a host whose publisher already holds a key
# is refused and changes nothing; --upgrade re-applies the pinned package and
# the configuration with the key the host holds, and --rotate mints a new key.
#
# Reads sudo password from stdin (line 1) and pipes it through ssh stdin to
# remote sudo -S. The remote body lives in scripts/internal/install-cwagent-remote.sh
# and is cat'd into the same pipe (no scp; no host-side temp files; no copy
# of this script lives on the host).
#
# The agent's IAM access key is minted, shown for vaulting and disposed of by
# this run rather than by the operator: see scripts/lib/iam-access-key.sh for why
# the whole lifecycle sits on a trap. There is nothing to create beforehand and
# nothing to shred afterwards.
#
# Prerequisites:
#   - ~/.ssh/config alias "footbag-staging" configured with User footbag
#   - terraform/staging applied. The publisher IAM user is declared there, and
#     so is the namespace condition on its write grant, so an install ahead of
#     that apply publishes into a namespace the grant does not allow and every
#     put is refused.
#
# A rotation is three runs, not one, because the operator has a metrics window
# to observe between them and because the retirement is the half that a rotation
# done by hand never reaches. Minting has visible progress; cutting the
# predecessor has none, so a rotation left to memory ends with two live keys.
#
# Usage. The install reads the sudo password from stdin, line 1, and shows the
# new key on the terminal, so it needs a real terminal as well as the redirect.
#
# Which file holds that password follows the account the alias connects as: the
# shared footbag account reads ~/AWS/AWS_OPERATOR.txt and your own named account
# reads the file below. A run started without the redirect names the one it
# needs. Production is its own script, and its host password is typed at the
# terminal, never filed.
#
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-cwagent-staging.sh
#
# A version bump keeps the agent's key: --upgrade installs the pinned package
# and the configuration and restarts the agent with the credentials file the
# host already holds, and mints nothing:
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-cwagent-staging.sh --upgrade
#
# The retirement asks the host which key it holds, so it takes the password too;
# only the delete touches no host and is run plainly:
#   < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-cwagent-staging.sh --retire <old-key-id>
#   bash scripts/install-cwagent-staging.sh --delete <old-key-id>
#
# Flags:
#   --rotate         Mint a second key alongside the existing one and install
#                    it. The old key stays active so metrics never stop.
#   --upgrade        Install the pinned version, keeping the key the host holds.
#                    Refused unless that key is one of the publisher's.
#   --retire <id>    Deactivate the predecessor, but only after proving the
#                    three host metrics are still bound and live. Refuses the
#                    key the host itself holds. Reversible. When the publisher
#                    holds two keys and the host neither, no rotation can mint
#                    the host its own and no metrics can be flowing from it, so
#                    the retirement goes ahead without the metrics proof.
#   --delete <id>    Remove a predecessor that is already inactive. The shared
#                    library refuses this while the key is still active.
#   --profile <p>    AWS profile for the IAM calls; else the identity this run
#                    settles and proves.

set -euo pipefail

# One closing report for the whole run, the host's half included: the remote
# half marks each of its problems on the stream and the send below folds them
# into this report. The library owns the exit and signal traps, so this script
# registers its cleanup with it rather than setting a trap of its own.
# shellcheck source=lib/closing-report.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/closing-report.sh"

PUBLISHER_USER="footbag-staging-cwagent-publisher"
VAULT_ENTRY="aws-footbag-staging-cwagent-publisher"
ENVIRONMENT="staging"

ROTATE=0
UPGRADE=0
AWS_PROFILE_ARG=""
ACTION="install"
OLD_KEY=""

usage() {
  cat <<'EOF'
Usage: < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-cwagent-staging.sh [--rotate | --upgrade] [--profile <p>]
   or: < ~/AWS/DEV_TESTER_HOST.txt bash scripts/install-cwagent-staging.sh --retire <old-key-id> [--profile <p>]
   or: bash scripts/install-cwagent-staging.sh --delete <old-key-id> [--profile <p>]

The install reads the sudo password from stdin (line 1) and shows the new access
key on the terminal, so it needs both the redirect and an interactive shell. The
retirement asks the host which key it holds, so it takes the password too; the
delete reaches no host and takes none.

  --rotate       mint a second key alongside the existing one and install it
  --upgrade      install the pinned version, keeping the key the host holds
  --retire <id>  deactivate the predecessor, once the metrics check passes
  --delete <id>  delete a predecessor that is already inactive
  --profile <p>  AWS profile for the IAM calls; else the identity this run proves
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --rotate) ROTATE=1; shift ;;
    --upgrade) UPGRADE=1; shift ;;
    --retire)
      ACTION="retire"
      OLD_KEY="${2:-}"
      shift 2 || { echo "ERROR: --retire requires the key id to retire" >&2; exit 2; }
      ;;
    --delete)
      ACTION="delete"
      OLD_KEY="${2:-}"
      shift 2 || { echo "ERROR: --delete requires the key id to delete" >&2; exit 2; }
      ;;
    --profile)
      AWS_PROFILE_ARG="${2:-}"
      shift 2 || { echo "ERROR: --profile requires an argument" >&2; exit 2; }
      ;;
    --help|-h) usage; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ "$ACTION" != "install" && -z "$OLD_KEY" ]]; then
  echo "ERROR: --${ACTION} needs the id of the key to ${ACTION}." >&2
  exit 2
fi
if [[ "$ACTION" != "install" && ( "$ROTATE" == "1" || "$UPGRADE" == "1" ) ]]; then
  echo "ERROR: --rotate and --upgrade install the agent and --${ACTION} cuts a key; they" >&2
  echo "       are separate runs with a metrics window between them, not one command." >&2
  exit 2
fi
if [[ "$ROTATE" == "1" && "$UPGRADE" == "1" ]]; then
  echo "ERROR: --rotate mints a new key and --upgrade keeps the one the host holds; name one." >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE="footbag-staging"

# The install and the retirement reach the host; only the delete does not.
# Demanding the redirect on the delete would make the operator point a password
# file at a command that has no use for one, which is how a password ends up
# answering a prompt.
#
# The file it names comes from the shared rule, so the line is pasteable by
# whoever is actually running it: a dev-and-tester on their named account and a
# footbag-operator holder on the shared account need different files, and a
# message that named either one outright would be wrong for the other.
if [[ "$ACTION" != "delete" && -t 0 ]]; then
  # shellcheck source=lib/operator-credential.sh
  source "${SCRIPT_DIR}/lib/operator-credential.sh"
  _cred="~/AWS/<your credential file>"
  operator_credential_select "$REMOTE" staging 2>/dev/null \
    && _cred="$OPERATOR_CREDENTIAL_DISPLAY"
  echo "ERROR: must receive sudo password on stdin." >&2
  echo "       Run via: < ${_cred} bash scripts/install-cwagent-staging.sh" >&2
  echo "" >&2
  usage >&2
  exit 1
fi
REMOTE_HALF="${SCRIPT_DIR}/internal/install-cwagent-remote.sh"
# Sent ahead of the remote half on the same stream: the half cannot source it.
REMOTE_REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
VERIFY_METRICS="${SCRIPT_DIR}/verify-cwagent-metrics.sh"

# shellcheck source=lib/ssh-known-hosts.sh
source "${SCRIPT_DIR}/lib/ssh-known-hosts.sh"
# shellcheck source=lib/iam-access-key.sh
source "${SCRIPT_DIR}/lib/iam-access-key.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# The pinned agent package, and the refusal a rebuilt host gets.
# shellcheck source=lib/tool-versions.sh
source "${SCRIPT_DIR}/lib/tool-versions.sh"
# shellcheck source=internal/bootstrap-host-rebuild-keys.sh
source "${SCRIPT_DIR}/internal/bootstrap-host-rebuild-keys.sh"

[[ -r "$REMOTE_HALF" ]] || cr_die "missing remote-half: $REMOTE_HALF"
[[ -r "$REMOTE_REPORT_LIB" ]] || cr_die "missing remote-half report library: $REMOTE_REPORT_LIB"

# The agent package is pinned to one version and one digest. Checked before
# anything is minted or any host is reached, so an unfilled pin costs nothing.
if [[ "$ACTION" == "install" ]]; then
  tool_pins_ok CWAGENT_VERSION CWAGENT_URL CWAGENT_SHA256 || exit 1
  tool_pin CWAGENT_VERSION; CWAGENT_VERSION="$TOOL_PIN_VALUE"
  tool_pin CWAGENT_URL;     CWAGENT_URL="$TOOL_PIN_VALUE"
  tool_pin CWAGENT_SHA256;  CWAGENT_SHA256="$TOOL_PIN_VALUE"
fi

if [[ -n "$AWS_PROFILE_ARG" ]]; then
  IAM_KEY_AWS_ARGS=(--profile "$AWS_PROFILE_ARG")
else
  # No profile named on the command line, so the identity is the one the shared
  # library settles and proves: whatever this shell already carries, or the
  # operator profile. This is the workstation half, which mints the key; the
  # host's own chain is a separate identity and is proved separately.
  # shellcheck source=lib/aws-profile.sh
  source "${SCRIPT_DIR}/lib/aws-profile.sh"
  aws_profile_ensure || exit 1
fi

# What the vault entry says this credential is, printed under Notes. The
# library holds no knowledge of any particular identity, so the description
# travels with the caller that knows it.
IAM_KEY_VAULT_NOTES="Long-lived IAM access key for the CloudWatch agent, which runs in
on-premises mode because a Lightsail host has no instance role and
the agent does not follow the source-profile chain. Installed at
/etc/amazon-cloudwatch-agent.aws/credentials, root-owned, mode 0600.
Sensitivity: narrow-service.
Rotation: re-run the installer with --rotate, then --retire <old-id>,
then --delete <old-id>, which is the order that keeps metrics flowing
throughout. The installer proves the metrics itself before it retires
anything, so no step of that depends on anyone remembering it."

# ── Retirement ───────────────────────────────────────────────────────────────
#
# The delete reaches no host. The retirement asks the host one question, which
# key its agent holds, so that the one key it must never cut is refused by id.
#
# The evidence is the point. "The agent is running" does not prove the new
# credential is the one publishing, and the alarms bind to an exact namespace,
# metric name and dimension set that a running agent can miss entirely. The
# verification script is the only thing in the tree that asserts the binding and
# the liveness together, so the retirement is conditioned on it rather than on
# the operator having run it earlier and remembered the result.
if [[ "$ACTION" != "install" ]]; then
  VERIFY_ARGS=(--target "$ENVIRONMENT")
  [[ -n "$AWS_PROFILE_ARG" ]] && VERIFY_ARGS+=(--profile "$AWS_PROFILE_ARG")

  case "$ACTION" in
    retire)
      # The key the agent on the host holds, read from its credentials file.
      # Metrics arriving prove some key publishes; they cannot say which, so the
      # host's own key is refused by id before the proof is consulted.
      require_pinned_known_hosts || exit 1
      require_operator_stdin "scripts/install-cwagent-staging.sh --retire ${OLD_KEY}" \
        "$REMOTE" "$ENVIRONMENT" || exit 1
      require_host_is "$REMOTE" "$ENVIRONMENT" || exit 1
      host_key_id_read "$REMOTE" /etc/amazon-cloudwatch-agent.aws/credentials "footbag-${ENVIRONMENT}-cwagent" || exit 1
      if [[ "$OLD_KEY" == "$HOST_KEY_ID" ]]; then
        echo "REFUSING: ${OLD_KEY} is the key the agent on ${REMOTE} publishes with." >&2
        echo "          Retiring it would stop the host's metrics. Nothing retired." >&2
        exit 1
      fi
      if rebuild_key_slots_blocked "$PUBLISHER_USER" "$HOST_KEY_ID"; then
        # Two keys on the publisher, neither on this host: no metrics can be
        # arriving from it, so the proof could only fail, and no rotation can
        # mint the host its own key until one of these is gone.
        echo "== ${PUBLISHER_USER} holds two keys and ${REMOTE} holds neither; retiring"
        echo "    ${OLD_KEY} frees the slot a rotation needs. No metrics proof is possible"
        echo "    or needed: neither key publishes from this host."
      else
      echo "== Proving the metrics still bind and are live before retiring ${OLD_KEY}"
      [[ -x "$VERIFY_METRICS" || -r "$VERIFY_METRICS" ]] || {
        echo "ERROR: missing ${VERIFY_METRICS}, which is the evidence this run" >&2
        echo "       requires. Nothing retired." >&2
        exit 1
      }
      if ! bash "$VERIFY_METRICS" "${VERIFY_ARGS[@]}" </dev/null; then
        echo "" >&2
        echo "ERROR: the host metrics are not bound and live, so the replacement" >&2
        echo "       key has not been shown to be the one publishing. Retiring" >&2
        echo "       the predecessor now is how monitoring goes quiet without" >&2
        echo "       anyone noticing. Nothing retired." >&2
        exit 1
      fi
      fi
      echo ""
      echo "Deactivating ${OLD_KEY} on ${PUBLISHER_USER}. Reversible: a deactivated"
      echo "key can be switched back on if something turns out to have depended on it."
      if ! confirm_from_tty "Type 'APPLY' to deactivate it: " "APPLY"; then
        echo "Not confirmed; the key is untouched." >&2
        exit 1
      fi
      iam_key_retire "$PUBLISHER_USER" "$OLD_KEY" deactivate || exit 1
      echo ""
      echo "Observe before deleting. Anything still holding the old key now fails"
      echo "visibly rather than silently, which is the point of the window."
      echo "Then:  bash scripts/install-cwagent-${ENVIRONMENT}.sh --delete ${OLD_KEY}"
      cr_proved "IAM accepted the deactivation of ${OLD_KEY} on ${PUBLISHER_USER}"
      cr_finish
      ;;
    delete)
      echo "== Deleting ${OLD_KEY} on ${PUBLISHER_USER}"
      echo "Not reversible, and the key id is never reissued. The library refuses"
      echo "this unless the key is already inactive."
      if ! confirm_from_tty "Type 'APPLY' to delete it: " "APPLY"; then
        echo "Not confirmed; the key is untouched." >&2
        exit 1
      fi
      iam_key_retire "$PUBLISHER_USER" "$OLD_KEY" delete || exit 1
      echo ""
      echo "Record the rotation date and the reason on the vault entry."
      cr_proved "IAM accepted the deletion of ${OLD_KEY} from ${PUBLISHER_USER}"
      cr_finish
      ;;
  esac
fi

# SSH options: parallel to scripts/deploy-code.sh.
require_pinned_known_hosts || exit 1
SSH_OPTS=("${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10" -o "ServerAliveInterval=15" -o "ServerAliveCountMax=4")

# Reachability, and that the host is staging, are proved before a credential
# exists, so an unreachable or wrong host costs nothing more than a wasted trip.
# The sudo password is the one line read from stdin, here, for both connections.
echo "== Deploy target: $REMOTE"
INVOCATION="scripts/install-cwagent-staging.sh"
[[ "$ROTATE" != "1" ]] || INVOCATION+=" --rotate"
[[ "$UPGRADE" != "1" ]] || INVOCATION+=" --upgrade"
require_operator_stdin "$INVOCATION" "$REMOTE" staging || exit 1
require_host_is "$REMOTE" staging || exit 1

# install_on_host <send-function>
# Runs the root-side install and folds every problem the half marked into this
# run's report. Only marked lines are read: the half's output is a package
# manager's and an agent's, whose ordinary lines carry words the default grammar
# would take for errors. The run is judged by both the half's exit and the
# errors it marked, so a half that marked an error and then exited zero still
# fails here, and no success line follows a failed half.
install_on_host() {
  if ! cr_run_marked "agent install on ${REMOTE}" -- "$1" \
       || (( ${#CR_ERRORS[@]} )); then
    echo >&2
    echo "FAILED: the agent on $REMOTE is not running on its new config; the closing report below names every error." >&2
    cr_unproved "the agent on ${REMOTE} running ${CWAGENT_VERSION} on a freshly translated config"
    cr_finish
  fi
  cr_proved "the agent on ${REMOTE} translated its config and runs ${CWAGENT_VERSION} (the host half's outcome check)"
  cr_unproved "publishing: scripts/verify-cwagent-metrics.sh --target ${ENVIRONMENT} proves the metrics bind to the alarms"
}

# A bare install onto a host holding none of the publisher's keys, while the
# publisher already holds one, is a rebuilt host: say so and name the rotation,
# rather than the bare count the shared library would give.
if (( ROTATE == 0 )); then
  host_key_id_read "$REMOTE" /etc/amazon-cloudwatch-agent.aws/credentials footbag-staging-cwagent || exit 1
  rebuild_key_check "$PUBLISHER_USER" "$HOST_KEY_ID" scripts/install-cwagent-staging.sh staging yes || exit 1
fi

if (( UPGRADE )); then
  # Only a key the publisher still holds is kept. A host whose key is gone from
  # the user, or holds none, would restart onto a credential that cannot
  # publish; that host needs --rotate.
  if [[ -z "$HOST_KEY_ID" ]] || ! rebuild_user_holds "$PUBLISHER_USER" "$HOST_KEY_ID"; then
    _cred="<operator credential file>"
    operator_credential_select "$REMOTE" staging 2>/dev/null && _cred="$OPERATOR_CREDENTIAL_DISPLAY"
    echo "REFUSING: --upgrade keeps the key the host holds, and ${REMOTE} holds" >&2
    echo "          ${HOST_KEY_ID:-none}, which is not a key of ${PUBLISHER_USER}." >&2
    echo "          Give it a key of its own instead:" >&2
    echo "            < ${_cred} bash scripts/install-cwagent-staging.sh --rotate" >&2
    exit 1
  fi
  echo "== Upgrading the agent to ${CWAGENT_VERSION}, keeping ${HOST_KEY_ID}"
  send_upgrade() {
    {
      printf '%s\n' "$SUDO_PASS"
      printf 'CWAGENT_KEEP_CREDENTIALS=%q\n' 1
      printf 'CWAGENT_VERSION=%q\n' "$CWAGENT_VERSION"
      printf 'CWAGENT_URL=%q\n' "$CWAGENT_URL"
      printf 'CWAGENT_SHA256=%q\n' "$CWAGENT_SHA256"
      cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
    } | "$HOST_SSH_BIN" "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash'
  }
  install_on_host send_upgrade
  echo
  echo "The agent on $REMOTE translated its config and is running ${CWAGENT_VERSION}; no key was minted or changed."
  echo "Publishing is not yet proven. Prove it:  scripts/verify-cwagent-metrics.sh --target staging"
  cr_finish
fi

# The key library's cleanup decides from how far the key travelled whether an
# unfinished run may withdraw it, and what it prints is an instruction the
# operator must see: a key it could not delete, or a vaulted one it kept. So a
# key an unfinished run leaves in either state is listed in the report as well
# as printed.
cwagent_key_cleanup() {
  local state="$IAM_KEY_STATE" akid="${IAM_KEY_AKID:-}"
  iam_key_cleanup
  case "$state" in
    minted|vaulted)
      cr_warn "the run stopped with the access key ${akid} ${state}; the lines above say whether it was deleted or kept"
      ;;
  esac
}
cr_cleanup cwagent_key_cleanup
iam_key_provision "$PUBLISHER_USER" "$VAULT_ENTRY" "$ROTATE" || exit 1

echo "== Running remote-as-root cwagent install via cat-pipe..."
# Exactly ONE line is read from stdin, not the whole file. `cat` here forwarded
# every line the operator credential file held, and sudo consumes only the first:
# any second line was inherited by the remote bash and executed as a root shell
# command. The shared helper reads one line for the same reason; this script is
# named by the rule as the model wire pattern, so it has to match it.
#
# printf lines emit shell-quoted variable assignments so the remote bash binds
# CWAGENT_AKID and CWAGENT_SAK before running the body. cat <body> appends
# the remote-half. Combined stream -> ssh stdin -> remote sudo -S consumes the
# password line -> bash inherits the rest, runs the assignments, then the body.
# Argv stays clean of secrets on every hop. This host takes the remote-half's
# default namespace, CWAgent/staging; production's installer passes its own. The password is
# the one line read before the host was confirmed. The client is the one the
# host check above used, so the session that carries the key goes where the
# confirmed one went, and a stand-in client under test is announced by the
# shared library.
send_install() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'CWAGENT_AKID=%q\n' "$IAM_KEY_AKID"
    printf 'CWAGENT_SAK=%q\n' "$IAM_KEY_SAK"
    printf 'CWAGENT_VERSION=%q\n' "$CWAGENT_VERSION"
    printf 'CWAGENT_URL=%q\n' "$CWAGENT_URL"
    printf 'CWAGENT_SHA256=%q\n' "$CWAGENT_SHA256"
    cat "$REMOTE_REPORT_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${SSH_OPTS[@]}" "$REMOTE" 'sudo -k -S -p "" bash'
}
install_on_host send_install

iam_key_commit

echo
echo "The agent on $REMOTE translated its config and is running ${CWAGENT_VERSION}; publishing is not yet proven."
echo
echo "Next, and before arming anything, prove the metrics bind to the alarms:"
echo "  scripts/verify-cwagent-metrics.sh --target staging"
if (( ROTATE == 1 )); then
  echo
  echo "This was a rotation. The previous key is still active, deliberately, so"
  echo "metrics never stopped. Deactivate and delete it once that check passes."
fi
cr_finish
