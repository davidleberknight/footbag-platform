#!/usr/bin/env bash
# setup-operator-workstation.sh
#
# Brings a new operator's workstation to the point where a deploy will run, and
# says plainly what is left when it cannot finish the job itself.
#
# WHY THIS EXISTS.
#
# Everything below is a set of steps an operator would otherwise hand-type: eight
# tools checked one at a time, gitignored secrets files created with the right
# umask, an SSH stanza with five fields, a credential file whose mode matters,
# and a verification block of three commands whose output needs interpreting.
# None of it is hard and all of it is the kind of step that is skipped under
# pressure or half-done, and every failure surfaces later as something that
# reads like an outage: a refused connection that looks like a firewall fault, a
# credential error that is really a missing stanza, a deploy that stops at
# terraform saying a variable is undeclared when the real answer is a symlink.
#
# So the setup is: run this, fix what it names, run it again.
#
# WHAT IT REFUSES TO DO.
#
#   - Take a secret from anywhere but the keyboard. The sudo password is typed,
#     never passed as a flag. On staging the one file it is read back from is
#     the operator credential file it was typed into, to prove the host's sudo
#     accepts it. On production it is typed at the login-and-sudo step and
#     proved there, and never written anywhere.
#   - Install system packages. It reports what is missing and how to get it,
#     because `sudo apt install` on somebody's machine is not this script's to
#     decide, and the instructions differ per platform.
#   - Clone anything, or choose where a checkout lives.
#   - Overwrite an SSH stanza or a staging credential file that already exists;
#     production's sudo password is typed, never filed. A stanza or a staging
#     file may hold something deliberate, and replacing either silently is how
#     an operator loses a working configuration. A missing stanza is written,
#     after the change is shown and confirmed.
#   - Report success on a step it only attempted.
#
# Production's sudo password is typed at the terminal by every script that
# needs it, and the workstation keeps no copy. A production run here proves the
# typed password on the host. --check asks for the password too, because sudo
# accepting it is the only proof it works.
#
# Usage:
#   bash scripts/setup-operator-workstation.sh --target staging
#   bash scripts/setup-operator-workstation.sh --target staging --check
#   bash scripts/setup-operator-workstation.sh --target production
#   bash scripts/setup-operator-workstation.sh --target staging \
#     --private-repo <path>
#
# Flags:
#   --target <staging|production>  which environment to set this machine up for.
#                                  No default: never inherited from ambient state.
#   --private-repo <path>          the private operations checkout. Needed only
#                                  before the wiring into it exists.
#   --check                        report what is missing, change nothing, and
#                                  exit non-zero if anything is.
#
# Safe to re-run. Every step reports "already done" rather than repeating work,
# which is what makes `--check` and the real run the same list in the same order.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/ssh-known-hosts.sh
source "${SCRIPT_DIR}/lib/ssh-known-hosts.sh"
# shellcheck source=lib/terminal.sh
source "${SCRIPT_DIR}/lib/terminal.sh"
# The AWS identity this run uses, supplied rather than exported by the operator,
# and the Terraform reads that identity makes possible.
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"
# shellcheck source=lib/terraform-output.sh
source "${SCRIPT_DIR}/lib/terraform-output.sh"
# require_target: the shared environment guard, so the refusal reads the same
# here as everywhere else.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# The stanza a workstation without the alias gets written.
# shellcheck source=lib/ssh-alias.sh
source "${SCRIPT_DIR}/lib/ssh-alias.sh"

TARGET=""
# Set when the alias does not resolve, so the step that reads the host address
# can write the stanza that needs it.
STANZA_MISSING=0
CHECK=0
TODO=0
PRIVATE_REPO=""
# The shared job role a dev-and-tester assumes, read out of a resolved ARN
# rather than inferred from any profile name. Taken from the shared library so
# there is one spelling of the role in the tree.
DEV_TESTER_ROLE_NAME="$FOOTBAG_DEV_TESTER_ROLE"
# Whether this run has an AWS identity that actually authenticates. Every step
# below that reaches AWS reads it, so that one dead credential is reported once,
# where it can be fixed, instead of three times in three other vocabularies.
IDENTITY_OK=0
# Whether this run acts as the shared job role, decided by the ARN AWS reports
# for the caller, never by a profile name. The job role is denied the Lightsail
# call that yields host keys (it also mints a root-shell certificate), so a run
# as that role verifies the pin its sealed delivery installed rather than
# rebuilding it, and needs none of the operator-only secrets files.
RUN_AS_JOB_ROLE=0
# The host address, once the step that reads it has succeeded.
HOST_ADDRESS=""

usage() {
  cat <<'EOF'
Usage: bash scripts/setup-operator-workstation.sh --target <staging|production>
         [--private-repo <path>] [--check]

Checks and completes the workstation setup a deploy needs: tools, the private
checkout wiring, the Terraform variable files, the AWS profiles, the SSH alias,
the staging credential file and the pinned host-key file, then proves the login
and the sudo password on the host. Reports what it cannot do itself.

Production's sudo password is typed, never filed: a production run asks for it
once and proves it.

  --target <env>          staging or production. Required; never defaulted.
  --private-repo <path>   your private operations checkout. Needed only before the
                          wiring exists, because two of the files checked here
                          live in it and are reached through a link that is not
                          made yet.
  --check                 report only, change nothing, non-zero if anything is
                          missing. On production it still asks for the sudo
                          password, to prove it.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --private-repo)
      PRIVATE_REPO="${2:-}"
      shift 2 || { echo "ERROR: --private-repo requires an argument" >&2; exit 2; }
      ;;
    --check) CHECK=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# The shared refusal rather than another copy of it, so an operator meets the
# same words here as in every other script that names an environment.
require_target "$TARGET" staging production || exit 2

ALIAS="footbag-${TARGET}"
PIN="${FOOTBAG_KNOWN_HOSTS:-$FOOTBAG_KNOWN_HOSTS_DEFAULT}"

# Which credential file this workstation needs follows the account the alias
# connects as, by the shared rule rather than a second copy of it here. The
# selection can fail on a machine this script is meant to report on rather than
# refuse -- no ssh yet, or a config that does not parse -- so a failure leaves
# the name empty and the step below says so. Guessing a name instead is exactly
# how one account's password ends up filed under another's.
CRED_FILE=""
CRED_ACCOUNT=""
if operator_credential_select "$ALIAS" "$TARGET" 2>/dev/null; then
  CRED_FILE="$OPERATOR_CREDENTIAL_FILE"
  CRED_ACCOUNT="$OPERATOR_CREDENTIAL_ACCOUNT"
fi

ok()   { printf '  [ok]    %s\n' "$1"; }
todo() { printf '  [TODO]  %s\n' "$1" >&2; TODO=$(( TODO + 1 )); }
step() { printf '\n== %s\n' "$1"; }
# Deliberately not counted, and deliberately not [ok]. For a state that is
# correct on one workstation and a gap on another, which this script cannot tell
# apart because nothing on a machine says whose key it is meant to hold.
# Counting it would fail an operator for not holding a credential they must not
# hold; calling it ok would report a break-glass route as fine when it is
# absent.
note() { printf '  [note]  %s\n' "$1"; }

# ── 1. Tools ─────────────────────────────────────────────────────────────────
#
# Reported rather than installed, and reported ALL AT ONCE. One `command -v`
# over the eight names, counting the lines of output, answers "how many" rather
# than "which", so a missing tool would be found by subtraction.
step "Tools the deploy needs"
declare -A TOOL_HINT=(
  [ssh]="openssh-client"
  [rsync]="rsync"
  [jq]="jq"
  [docker]="the container runtime install in the developer onboarding guide"
  [aws]="bash scripts/setup-dev-workstation.sh --aws installs the pinned AWS CLI v2"
  [terraform]="bash scripts/setup-dev-workstation.sh installs the pinned version"
  [sqlite3]="sqlite3"
  [age]="age, which seals and opens a dev-and-tester's delivery (sudo apt install age)"
)
for tool in ssh rsync jq docker aws terraform sqlite3 age; do
  if command -v "$tool" >/dev/null 2>&1; then
    ok "$tool"
  else
    todo "$tool is not installed — ${TOOL_HINT[$tool]}"
  fi
done

# Present is not enough for Terraform: every tree declares exactly the version
# the push gate runs, so any other release is refused at init. The check is the
# shared one, reading the pin from the workflow rather than restating it.
# shellcheck source=lib/tool-report.sh
source "${SCRIPT_DIR}/lib/tool-report.sh"
if command -v terraform >/dev/null 2>&1; then
  tf_problem="$(_tool_report_check terraform "$REPO_ROOT")"
  if [[ -n "$tf_problem" ]]; then
    todo "${tf_problem%% Install*} Run: bash scripts/setup-dev-workstation.sh"
  fi
fi

# Installed is not running, and the rule these scripts follow is that a check
# asserts the outcome rather than the invocation. On Windows with Docker Desktop
# not started, `command -v docker` passes and the deploy fails much later at the
# image build, which reads as a deploy fault rather than as a daemon nobody
# started.
if command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    ok "the docker daemon is running"
  else
    todo "docker is installed but its daemon is not reachable — start Docker Desktop, or the docker service, before deploying"
  fi
fi

# Settled before the steps that depend on it, by the same library call the AWS
# profiles step makes, so steps 2 and 3 are decided by the identity this run
# actually settles on rather than by a guess at it. Settled once, here, because
# each call starts the AWS CLI, which costs about a second. What the library
# says while settling it is held back and printed by the AWS profiles step,
# where it has always appeared and where a failure is reported and fixed. A run
# with no working identity stays classified as not the job role.
EARLY_ENSURE_RC=1
EARLY_ENSURE_ERR=""
if command -v aws >/dev/null 2>&1; then
  _ensure_err="$(mktemp)"
  EARLY_ENSURE_RC=0
  aws_profile_ensure 2>"$_ensure_err" || EARLY_ENSURE_RC=$?
  EARLY_ENSURE_ERR="$(cat "$_ensure_err")"
  rm -f -- "$_ensure_err"
  unset _ensure_err
  if (( EARLY_ENSURE_RC == 0 )) \
     && [[ "${AWS_IDENTITY_ARN:-}" == *":assumed-role/${DEV_TESTER_ROLE_NAME}/"* ]]; then
    RUN_AS_JOB_ROLE=1
  fi
fi

# ── 2. The gitignored Terraform secrets files ────────────────────────────────
#
# BEFORE the wiring, and that order is the whole point. These files are
# gitignored and are the operator's to create, so no clone carries them; the
# wiring script skips a secrets link whose file is absent, so creating them
# first is what lets one wiring run link all three. Checked after the wiring,
# this step would look for the files THROUGH links the wiring had skipped.
#
# Resolved from the checkout path rather than through the link, for the same
# reason.
step "Terraform variable files that no clone can give you"
PRIVATE_LINK="${SETUP_OPERATOR_PRIVATE_LINK:-${REPO_ROOT}/footbag_private_repo}"
if [[ -n "${SETUP_OPERATOR_PRIVATE_LINK:-}" ]]; then
  echo "SYNTHETIC: private checkout link='${PRIVATE_LINK}' -- this run reads a stand-in." >&2
fi
PRIVATE_DIR=""
if [[ -n "$PRIVATE_REPO" ]]; then
  PRIVATE_DIR="$PRIVATE_REPO"
elif [[ -d "$PRIVATE_LINK" ]]; then
  PRIVATE_DIR="$PRIVATE_LINK"
fi

if [[ -z "$PRIVATE_DIR" ]] && (( RUN_AS_JOB_ROLE )); then
  # A dev-and-tester deploys and tests staging without the private checkout;
  # only a Terraform apply needs it, and terraform-apply.sh says so itself.
  note "no private operations checkout here, and a run as the ${DEV_TESTER_ROLE_NAME} role does not need one: deploying and testing staging read no values file"
elif [[ -z "$PRIVATE_DIR" ]]; then
  todo "cannot find the companion checkout: re-run with --private-repo <path to your private operations checkout>"
  todo "and inside it create the gitignored secrets files, mode 600: terraform/staging.secrets.auto.tfvars and terraform/production.secrets.auto.tfvars, each one line reading alarm_email = \"<the operations mailbox on the mail-ifpa-aws vault entry>\", and terraform/shared.secrets.auto.tfvars, empty"
elif [[ ! -d "${PRIVATE_DIR}/terraform" ]]; then
  todo "${PRIVATE_DIR}/terraform does not exist; is that really the private operations checkout?"
else
  for env_name in staging production shared; do
    secrets="${PRIVATE_DIR}/terraform/${env_name}.secrets.auto.tfvars"
    if [[ -f "$secrets" ]]; then
      ok "${env_name}.secrets.auto.tfvars exists"
    elif (( RUN_AS_JOB_ROLE )); then
      # Its values are vault-governed and only an apply reads them; a run as the
      # job role initializes and reads outputs, which needs none of them.
      note "${env_name}.secrets.auto.tfvars is not here, and a run as the ${DEV_TESTER_ROLE_NAME} role does not need it: only a footbag-operator apply reads it"
    elif [[ "$env_name" == "shared" ]]; then
      # The shared tree's sensitive values are the account's alternate contacts,
      # each defaulted to null and read only once that tree's gate for them is
      # flipped, so an empty file is complete until then.
      if (( CHECK )); then
        todo "${secrets} is missing; create it empty, mode 600 (it takes the account alternate contacts only once they are enabled)"
      else
        ( umask 077 && : >> "$secrets" ) || { todo "could not create ${secrets}"; continue; }
        chmod 600 "$secrets" 2>/dev/null || true
        ok "shared.secrets.auto.tfvars created, empty (complete until the account alternate contacts are enabled)"
      fi
    elif (( CHECK )); then
      # The path and the contents, in the message the operator actually sees.
      # `--check` is what the card tells her to run first, so a TODO that only
      # names the file is the one message that never helps.
      todo "${secrets} is missing; create it with one line: alarm_email = \"<the operations mailbox on the mail-ifpa-aws vault entry>\", mode 600"
    else
      ( umask 077 && : >> "$secrets" ) || { todo "could not create ${secrets}"; continue; }
      chmod 600 "$secrets" 2>/dev/null || true
      ok "${env_name}.secrets.auto.tfvars created, empty"
      todo "${secrets} needs its one line: alarm_email = \"<the operations mailbox on the mail-ifpa-aws vault entry>\""
    fi
  done
fi

# ── 3. The companion checkout and its symlinks ───────────────────────────────
#
# Delegated rather than reimplemented: that script already verifies every link
# resolves, which is the check nobody does by hand and the reason a link to a
# file the private checkout lacks looks healthy in `ls -l`.
step "Private checkout wiring"
WIRING_CMD="${SETUP_OPERATOR_WIRING_CMD:-${SCRIPT_DIR}/setup_private_repo.sh}"
if [[ -n "${SETUP_OPERATOR_WIRING_CMD:-}" ]]; then
  echo "SYNTHETIC: wiring check='${WIRING_CMD}' -- this run proves nothing about the links." >&2
fi
if bash "$WIRING_CMD" --check >/dev/null 2>&1; then
  ok "all links wired and resolving"
elif (( RUN_AS_JOB_ROLE )); then
  note "the private checkout links are not wired, and a run as the ${DEV_TESTER_ROLE_NAME} role does not need them: only a Terraform apply reads the values they reach"
elif [[ -n "$PRIVATE_REPO" ]]; then
  todo "links are not wired — run: bash scripts/setup_private_repo.sh --private-repo ${PRIVATE_REPO}"
  todo "it skips any secrets file above that does not exist yet; create those first, or run it again once you have"
else
  todo "links are not wired — run: bash scripts/setup_private_repo.sh --private-repo <path to your private operations checkout>"
fi

# ── 4. AWS credentials and the chained runtime profiles ──────────────────────
#
# Proved, not listed, and this step is where that distinction was missing. A
# profile name in `aws configure list-profiles` answers "is one configured",
# which is a different question from "does it still authenticate": a key that
# has been deactivated, deleted or rotated away leaves its profile in that list
# untouched. So a dead credential collected three `[ok]` lines here and then
# surfaced four steps down as a terraform read failing on its own terms, which
# reads as an uninitialised tree. That is exactly the failure class
# scripts/lib/aws-profile.sh exists to end, and this was the last step in the
# run still reporting the invocation rather than the outcome.
#
# One call to AWS for the operator identity, latched inside the library so steps
# 7, 7a and 8 pay nothing further, plus one per chained runtime profile. The
# chain is proved for the same reason and for one more: the deploy runs a smoke
# check that assumes one of those roles, so a runtime profile that exists but
# cannot be assumed fails the deploy at its last step rather than here.
step "AWS profiles"
if ! command -v aws >/dev/null 2>&1; then
  todo "the AWS CLI is not installed, so no profile can be checked or proved"
elif ! { [[ -n "$EARLY_ENSURE_ERR" ]] && printf '%s\n' "$EARLY_ENSURE_ERR" >&2; (( EARLY_ENSURE_RC == 0 )); }; then
  # The library has already named the credential and printed the command that
  # installs the current one, so this adds the verdict and repeats none of it.
  todo "this run has no AWS identity that authenticates; the message just above names the fix"
else
  IDENTITY_OK=1
  # The proved identity is the authority for the steps after this one; the
  # early probe only stood in for it until now.
  RUN_AS_JOB_ROLE=0
  [[ "$AWS_IDENTITY_ARN" == *":assumed-role/${DEV_TESTER_ROLE_NAME}/"* ]] && RUN_AS_JOB_ROLE=1
  # The ARN is on the library's own line immediately above, in the wording every
  # script in this tree uses, and it may name a profile this script supplied or
  # one the operator's shell already carried. Repeating it here would say the
  # same thing twice and would have to guess which of those two it was.
  ok "that identity authenticates against AWS"

  # What this workstation's AWS config carries, reported as configuration and
  # never turned into a verdict about the person at the keyboard. A profile
  # names a key to sign with or a role to assume; it is not an identity, and
  # nothing on a machine says who should be sitting at it, which this file
  # states plainly further up. The identity is the ARN a profile resolves to,
  # which is what the checks below read.
  if aws_profile_exists "$FOOTBAG_OPERATOR_PROFILE"; then
    ok "the ${FOOTBAG_OPERATOR_PROFILE} profile is configured on this workstation"
  else
    note "no ${FOOTBAG_OPERATOR_PROFILE} profile here, which says nothing about whether you should hold that key"
  fi

  # The job role a dev-and-tester assumes for everyday work, and the session
  # name it carries. On a shared role the session name IS the attribution, so a
  # chain that resolves under the wrong name is worse than one that does not
  # resolve: it works, and it records this person's actions as somebody else's.
  if aws_profile_exists "$FOOTBAG_DEV_TESTER_PROFILE"; then
    # Resolved rather than merely listed, and then read: the ARN is what says
    # both that the assume-role step happened and whose name the session
    # carries. Either alone would pass on a chain that works and misattributes.
    if aws_identity_resolve "$FOOTBAG_DEV_TESTER_PROFILE"; then
      if [[ "$AWS_IDENTITY_ARN" == *":assumed-role/${DEV_TESTER_ROLE_NAME}/"* ]]; then
        ok "the ${FOOTBAG_DEV_TESTER_PROFILE} profile assumes the ${DEV_TESTER_ROLE_NAME} role as ${AWS_IDENTITY_ARN##*/}"
      else
        todo "the ${FOOTBAG_DEV_TESTER_PROFILE} profile resolves to ${AWS_IDENTITY_ARN}, which is not a session of the ${DEV_TESTER_ROLE_NAME} role, so the assume-role step did not happen"
      fi
    else
      todo "the ${FOOTBAG_DEV_TESTER_PROFILE} profile is configured but does not resolve; your key is reissued by onboarding you again, which a footbag-operator holder arranges with you"
    fi
  else
    note "no ${FOOTBAG_DEV_TESTER_PROFILE} profile here, so this workstation has no configured route to the ${DEV_TESTER_ROLE_NAME} role. Where that route is meant to exist, it arrives sealed from a holder's bash scripts/onboard-dev-tester.sh and is written here by bash scripts/accept-dev-tester-onboarding.sh"
  fi

  # Missing and unassumable are different faults with different owners, so they
  # are reported separately: the installer writes a missing profile, whereas a
  # profile that resolves to its own source identity means the assume-role grant
  # on the principal it sources from is absent, which is not the newcomer's to
  # fix.
  #
  # Which runtime chains a workstation should carry follows from whose key it
  # holds, and this script cannot know that: a profile's presence says nothing
  # about who owns the machine. It reports the absence and names both writers
  # rather than ruling on whether the absence is a gap. The onboarding writes
  # the staging chain for a dev-and-tester, chained off the profile that assumes
  # the job role; the key install writes both for the directly authenticated
  # identity. There is no production chain for a dev-and-tester by design,
  # because production's runtime role trusts that user and not the
  # ${DEV_TESTER_ROLE_NAME} role, and a profile that resolved and then could not
  # assume would read as a fault rather than as that boundary working.
  #
  # Each chain that is present is proved on its own. A dev-and-tester's machine
  # carries the staging chain and no production one, and that absence must not
  # stop the one chain they use from being checked.
  _runtime_present=()
  for rt in footbag-staging-runtime footbag-production-runtime; do
    if aws_profile_exists "$rt"; then
      _runtime_present+=("$rt")
    else
      note "$rt is not configured here. The onboarding writes the staging chain for a dev-and-tester; bash scripts/install-operator-key.sh writes both for the directly authenticated identity. Which of those applies is a fact about whose key this machine holds, not one this check can read"
    fi
  done
  if (( ${#_runtime_present[@]} == 2 )); then
    if aws_identity_require_chain "${_runtime_present[@]}"; then
      ok "both chained runtime profiles assume their roles"
    else
      todo "a chained runtime profile is configured but does not assume its role. That is the assume-role permission on whichever principal it sources from, rather than anything on this machine, so report it rather than reinstalling."
    fi
  elif (( ${#_runtime_present[@]} == 1 )); then
    if aws_identity_require_chain "${_runtime_present[0]}"; then
      ok "${_runtime_present[0]} assumes its role"
    else
      todo "${_runtime_present[0]} is configured but does not assume its role. That is the assume-role permission on whichever principal it sources from, rather than anything on this machine, so report it rather than reinstalling."
    fi
  fi
  unset _runtime_present
fi

# ── 5. The SSH alias ─────────────────────────────────────────────────────────
#
# Checked through `ssh -G`, which is what the deploy itself resolves, rather
# than by reading the config file: an alias can be defined in an Include, and a
# stanza that exists but does not match is the failure this is looking for.
#
# A missing stanza is written further down, at the step that reads the host
# address it needs, with the change shown first; one this machine already
# carries is the operator's and is never edited. What it writes is the default
# every run takes: the shared account and the main key.
step "SSH alias ${ALIAS}"
if command -v ssh >/dev/null 2>&1; then
  # Read once, and tolerate a failure rather than aborting on it. `ssh -G` exits
  # 0 for an alias it does not know, echoing the name back, which is the case
  # handled below; but a malformed ~/.ssh/config makes it exit non-zero, and
  # under `pipefail` that would kill this run instead of reporting it.
  SSH_G="$(ssh -G "$ALIAS" 2>/dev/null || true)"
  RESOLVED_HOST="$(printf '%s\n' "$SSH_G" | awk '/^hostname /{print $2}' | tail -1)"
  RESOLVED_USER="$(printf '%s\n' "$SSH_G" | awk '/^user /{print $2}' | tail -1)"
  RESOLVED_PORT="$(printf '%s\n' "$SSH_G" | awk '/^port /{print $2}' | tail -1)"
  if [[ -z "$SSH_G" ]]; then
    todo "ssh could not read your SSH configuration at all; check ~/.ssh/config parses"
  elif [[ -z "$RESOLVED_HOST" || "$RESOLVED_HOST" == "$ALIAS" ]]; then
    STANZA_MISSING=1
    if (( CHECK )); then
      todo "${ALIAS} does not resolve — run this without --check and it writes the stanza, once it can read the host address"
    else
      echo "  ${ALIAS} does not resolve; its stanza is written at the host-address step below"
    fi
  else
    ok "${ALIAS} resolves to ${RESOLVED_HOST}, connecting as ${RESOLVED_USER} on port ${RESOLVED_PORT}"
    [[ "$RESOLVED_PORT" == "2222" ]] || todo "${ALIAS} resolves to port ${RESOLVED_PORT}; the deploy alias uses 2222"
    # The account the alias resolves as decides which account the host sees AND,
    # through the shared credential rule, which of the four files every script
    # on this path reads. By default that is the shared account, for every run.
    # A named account is reached only by a command run through
    # scripts/as-dev-tester.sh --account <name>, through the Match block
    # onboarding writes; running this check that way proves that path, and this
    # line then names the named account. The sudo proof at the end of this run is
    # what actually settles either.
    if [[ "$RESOLVED_USER" == "$OPERATOR_SHARED_ACCOUNT" ]]; then
      ok "${ALIAS} connects as the shared '${RESOLVED_USER}' account"
    elif [[ "${AWS_PROFILE:-}" == "${FOOTBAG_DEV_TESTER_PROFILE:-FootbagDevTester}" ]]; then
      ok "${ALIAS} connects as the named account '${RESOLVED_USER}' for this wrapped run"
    else
      todo "${ALIAS} connects as '${RESOLVED_USER}' by default; the default is the shared '${OPERATOR_SHARED_ACCOUNT}' account. Change its User line back to ${OPERATOR_SHARED_ACCOUNT}; a named account is reached through scripts/as-dev-tester.sh --account <name>"
    fi
    # IdentitiesOnly matters: without it ssh offers every key the agent holds and
    # the server can refuse the lot before reaching hers.
    if ! grep -qi '^identitiesonly yes' <<< "$SSH_G"; then
      todo "${ALIAS} does not set 'IdentitiesOnly yes'; without it ssh offers every key your agent holds and the host can refuse them all before reaching yours"
    fi

    # Nothing here inspects the alias's host-key settings, and that is deliberate.
    # The pin is carried by the scripts, which pass it on their own command line
    # where it outranks any configuration file. An operator's alias does not need
    # to carry it because no operator types a command against these hosts: every
    # connection on this path is made by a script, including the login and sudo
    # proof at the end of this run. A runbook that hands somebody a raw ssh is the
    # defect, and the answer is to remove the raw ssh rather than to reach into
    # anybody's ~/.ssh/config.
  fi
else
  todo "ssh is not installed, so the alias cannot be checked"
fi

# ── 6. The operator credential file ──────────────────────────────────────────
#
# The password is typed, never taken from a flag or a file this script names.
# What is automated is the file mode, the single-line shape, and the check that
# it is not empty. A stray character becomes part of the password and fails on
# the host as a permissions problem.
#
# The directory holding it is checked too, and that check exists because its
# absence was doing real harm. The 700 is applied only on the path that creates
# the directory, which is skipped whenever the file already exists, so a
# directory made earlier or by hand kept whatever mode it was given and nothing
# ever looked again. It matters more than it sounds: the same directory holds
# the credential vault, so one wide mode exposes both, and this was found at 755
# on a machine that had been operating for months.
#
# Reported rather than corrected, and not counted as done. A mode that was wide
# has already been wide: narrowing it now does not unread whatever could read
# it, so the operator needs to decide what else that implies rather than watch a
# script quietly tidy it.
step "Operator credential file"
CRED_DIR="${HOME}/AWS"
if [[ -d "$CRED_DIR" ]]; then
  dir_mode="$(stat -c '%a' "$CRED_DIR" 2>/dev/null || echo "")"
  if [[ -z "$dir_mode" ]]; then
    todo "could not read the mode of ~/AWS, so whether it is private is unknown; a credential directory that cannot be checked is not treated as safe"
  elif [[ "$dir_mode" != "700" ]]; then
    todo "~/AWS has mode ${dir_mode}; it must be 700. It holds every host sudo password on this machine and the credential vault beside them, so a wider mode exposes both. Narrowing it does not undo what could already read it: 'chmod 700 ~/AWS', then treat what it held as having been exposed"
  else
    ok "~/AWS mode 700"
  fi
fi
if [[ "$TARGET" == "production" && -n "$CRED_ACCOUNT" ]]; then
  # Production files nothing; its password is proved at the login-and-sudo step.
  ok "no production credential file: the production sudo password is typed at the terminal"
elif [[ -z "$CRED_FILE" ]]; then
  todo "cannot tell which credential file this workstation needs, because the account ${ALIAS} connects as could not be read. Fix the SSH alias first: the account picks the file, and the shared account's file is not a safe default for a named one"
elif [[ -f "$CRED_FILE" ]]; then
  mode="$(stat -c '%a' "$CRED_FILE" 2>/dev/null || echo "")"
  # `|| true`, not `|| echo 0`: `grep -c` PRINTS its count and THEN exits 1 when
  # that count is zero, so the fallback appended a second line and the arithmetic
  # below died on "0\n0" — a bash syntax error that aborts this whole run under
  # `set -e`, turning a report into a crash on exactly the empty-file case this
  # check exists to catch.
  lines="$(grep -c . "$CRED_FILE" 2>/dev/null || true)"
  [[ "$lines" =~ ^[0-9]+$ ]] || lines=0
  if [[ "$mode" != "600" && "$mode" != "400" ]]; then
    todo "$(basename "$CRED_FILE") has mode ${mode:-unknown}; the deploy refuses anything but 600 or 400, and a file that was readable must be assumed to have been read, so rotate the password as well as the mode"
  elif (( lines != 1 )); then
    todo "$(basename "$CRED_FILE") holds ${lines} non-empty lines; it must hold exactly one, the password alone"
  else
    ok "$(basename "$CRED_FILE") present, one line, mode ${mode}"
  fi
elif (( RUN_AS_JOB_ROLE )); then
  # A dev-and-tester's own password file is written by accepting the
  # onboarding, which proves sudo with it on the host. This run writes no
  # credential file, so a wrapped run on a machine that also holds the shared
  # account's files can never create or replace one of them.
  todo "$(basename "$CRED_FILE") is missing; it is written when you accept your onboarding: bash scripts/accept-dev-tester-onboarding.sh --target ${TARGET} --account ${CRED_ACCOUNT:-<your_name>}"
elif (( CHECK )); then
  todo "$(basename "$CRED_FILE") is missing"
else
  mkdir -p -m 700 "${HOME}/AWS"
  if terminal_present --with-stdin; then
    echo "  The ${TARGET} host sudo password for '${CRED_ACCOUNT}', the account ${ALIAS}"
    echo "  connects as. It is not shown as you type."
    printf '  Password: '
    IFS= read -rs typed < /dev/tty || typed=""
    printf '\n'
    if [[ -z "$typed" ]]; then
      todo "nothing was typed, so $(basename "$CRED_FILE") was not created"
    else
      ( umask 077 && printf '%s\n' "$typed" > "$CRED_FILE" )
      chmod 600 "$CRED_FILE"
      unset typed
      ok "$(basename "$CRED_FILE") written, one line, mode 600"
    fi
  else
    todo "$(basename "$CRED_FILE") is missing and there is no terminal to type it on; re-run from an interactive shell"
  fi
fi

# ── 7. The Terraform tree, which the pin step reads the host address from ────
#
# Its own step, because otherwise its failure arrives disguised. The pin step
# below discards install-known-hosts' output, so an uninitialised tree, an
# expired key and a genuinely stale pin all produced the same sentence: "missing
# or stale". Named here, the operator gets the one that is true.
step "Terraform tree for ${TARGET}"
if [[ -d "${REPO_ROOT}/terraform/${TARGET}/.terraform" ]]; then
  ok "terraform/${TARGET} is initialised"
elif (( CHECK )); then
  todo "terraform/${TARGET} has never been initialised; re-run without --check and this is done for you"
elif ! command -v terraform >/dev/null 2>&1; then
  todo "terraform is not installed, so the tree cannot be initialised"
elif (( IDENTITY_OK == 0 )); then
  # Said once, above, where it can be fixed. Without this the init below would
  # meet the same refusal and print it a second time, which reads as a second
  # fault rather than the same one.
  todo "terraform/${TARGET} cannot be initialised without a working AWS identity; fix the AWS profiles step above first"
else
  # Run rather than instructed. It downloads providers and connects to the remote
  # state, changes no infrastructure and is safe to repeat, so there is nothing
  # here for a person to decide.
  #
  # The identity comes from the shared library, which is the whole reason this is
  # not a command in a document: a hand-typed terraform has no identity on a
  # workstation with no default profile, so the card had to teach an AWS_PROFILE=
  # prefix — the export-a-variable-to-choose-an-identity shape removed everywhere
  # else in this tree.
  echo "    initialising (downloads providers, changes no infrastructure)..."
  if aws_profile_ensure && terraform -chdir="terraform/${TARGET}" init -input=false >/dev/null 2>&1; then
    ok "terraform/${TARGET} initialised"
  else
    todo "could not initialise terraform/${TARGET}. Re-run this to see terraform's own message: terraform -chdir=terraform/${TARGET} init"
  fi
fi

# ── 7a. The host address, so the SSH stanza does not need a typed command ────
#
# The stanza below is the operator's to write, and it needs one value nothing
# else on the workstation has. Printed here rather than left to a hand-typed
# `terraform output`, which needs an identity this machine has no default for.
step "Host address for ${TARGET}"
if (( IDENTITY_OK == 0 )); then
  # The read below needs an identity, and without this guard its failure was
  # reported as an uninitialised tree. On a machine whose tree IS initialised
  # that produced the one message an operator cannot act on: advice to
  # initialise a tree this run had just reported as initialised, two steps up.
  todo "cannot read the ${TARGET} host address without a working AWS identity; fix the AWS profiles step above"
elif tf_output_read "terraform/${TARGET}" lightsail_static_ip 2>/dev/null; then
  ok "${TARGET} host address: ${TF_OUTPUT_VALUE}"
  HOST_ADDRESS="$TF_OUTPUT_VALUE"
  if (( STANZA_MISSING && RUN_AS_JOB_ROLE )); then
    # Accepting the onboarding writes the stanza and the block beside it that a
    # wrapped run connects through. A run as the role writes neither, so it can
    # never touch an alias an administrator relies on.
    todo "${ALIAS} does not resolve; accepting your onboarding writes it: bash scripts/accept-dev-tester-onboarding.sh --target ${TARGET} --account <your_name>"
  elif (( STANZA_MISSING && ! CHECK )); then
    # The operator's own file: the change is shown, confirmed and only then
    # written, and a result ssh would not parse is never handed back.
    SSH_CONFIG_FILE="${HOME}/.ssh/config"
    STANZA_TMP="$(umask 077 && mktemp)"
    _rc=0
    ssh_alias_add_stanza "$SSH_CONFIG_FILE" "$ALIAS" "$TF_OUTPUT_VALUE" 2222 "$STANZA_TMP" || _rc=$?
    if (( _rc == 0 )) && terminal_present; then
      echo "  The ${ALIAS} stanza this adds to ${SSH_CONFIG_FILE}:"
      if [[ -f "$SSH_CONFIG_FILE" ]]; then diff -u "$SSH_CONFIG_FILE" "$STANZA_TMP" || true
      else diff -u /dev/null "$STANZA_TMP" || true; fi
      if confirm_from_tty "  Type 'APPLY' to add it: " "APPLY"; then
        mkdir -p -m 700 -- "$(dirname -- "$SSH_CONFIG_FILE")"
        [[ -e "$SSH_CONFIG_FILE" ]] || ( umask 077 && : > "$SSH_CONFIG_FILE" )
        cat "$STANZA_TMP" > "$SSH_CONFIG_FILE"
        ok "${ALIAS} stanza written; it connects as the shared account with ~/.ssh/id_ed25519"
      else
        todo "${ALIAS} stanza not written; re-run and type APPLY to add it"
      fi
    elif (( _rc == 0 )); then
      todo "${ALIAS} does not resolve, and there is no terminal to confirm writing its stanza on"
    else
      todo "could not write a ${ALIAS} stanza into ${SSH_CONFIG_FILE}; check the file parses"
    fi
    rm -f -- "$STANZA_TMP"
    unset _rc
  fi
else
  todo "could not read the ${TARGET} host address; it comes from Terraform and is written down nowhere else, so initialise the tree first"
fi

# ── 8. The pinned host-key file ──────────────────────────────────────────────
#
# Output shown rather than discarded. It names its own cause when it fails, and
# hiding that was what made every distinct failure read as the same one.
step "Pinned host-key file"
if (( IDENTITY_OK == 0 )); then
  # The pin is built from the Lightsail API and the Terraform output, and judged
  # current against the instance's Lightsail record, so both need the same
  # identity. Named here rather than left to read as a stale pin.
  todo "cannot build or check the pin for ${TARGET} without a working AWS identity: it is built from the Lightsail API and the Terraform output, and checked against the instance's Lightsail record. Fix the AWS profiles step above."
elif (( RUN_AS_JOB_ROLE )); then
  # The role cannot read the host keys, so the pin it relies on arrived sealed in
  # its delivery. Verified where it is: present, not writable by others, and
  # holding this host on the SSH port the alias uses.
  _pin="${FOOTBAG_KNOWN_HOSTS:-$FOOTBAG_KNOWN_HOSTS_DEFAULT}"
  if [[ -z "$HOST_ADDRESS" ]]; then
    todo "cannot check the pin for ${TARGET} without the host address; fix the host address step above"
  elif require_pinned_known_hosts >/dev/null 2>&1 \
       && ssh-keygen -F "[${HOST_ADDRESS}]:2222" -f "$_pin" >/dev/null 2>&1; then
    ok "pinned for ${TARGET} (${HOST_ADDRESS}), as installed by your delivery"
  else
    todo "no usable pin for ${TARGET} (${HOST_ADDRESS}) in ${_pin}; it arrives sealed in your onboarding: bash scripts/accept-dev-tester-onboarding.sh --target ${TARGET} --account <your_name>"
  fi
  unset _pin
elif (( CHECK )); then
  if bash "${SCRIPT_DIR}/install-known-hosts.sh" --target "$TARGET" --check >/dev/null 2>&1; then
    ok "pinned and current for ${TARGET}"
  else
    todo "the pin for ${TARGET} is missing, stale, or could not be built — see why, minting nothing, with: bash scripts/install-known-hosts.sh --target ${TARGET} --check; rebuild it without --check, which mints once and fires the break-glass alarm"
  fi
elif bash "${SCRIPT_DIR}/install-known-hosts.sh" --target "$TARGET"; then
  ok "pinned and verified"
else
  todo "could not build the pin; the message above says why"
fi

# ── 9. Prove the login and the sudo password, rather than inferring them ─────
#
# The files being present is not the same as the credentials working, and the
# rule these scripts follow is that a check asserts the outcome. A wrong password
# in a well-formed file passes every check above and is then discovered mid-deploy,
# after it has already been piped to the host.
#
# This also keeps hand-typed `ssh` out of the operator's path. Asking for
# `ssh <alias> "uptime"` and `ssh <alias> "sudo -v"` by hand would be a runbook
# doing a script's job: a hand-typed ssh does not carry the pinned host-key file,
# so the very command an operator ran to check their access would be the one
# connection in the whole path with nothing verifying the host it reached.
# Here it goes through the same pin the deploy uses.
#
# On production the password is typed here, once, and proved like any other.
# It is read with the same terminal helpers the shared acquisition uses, not
# through that acquisition: the acquisition would take a value handed on by a
# calling run, and the point here is that the person at this keyboard holds the
# password.
step "Login and sudo on ${ALIAS}"
_probe_pass=""
_probe_from=""
if [[ "$TARGET" == "production" && -n "$CRED_ACCOUNT" ]]; then
  if command -v ssh >/dev/null 2>&1 && require_pinned_known_hosts 2>/dev/null; then
    if terminal_present --with-stdin; then
      tty_discard_pending
      printf '  Host sudo password for %s (not shown): ' "$ALIAS" > /dev/tty
      IFS= read -rs _probe_pass < /dev/tty || _probe_pass=""
      printf '\n' > /dev/tty
      _probe_from="the password typed"
      [[ -n "$_probe_pass" ]] || todo "nothing was typed, so sudo on ${ALIAS} was not proved"
    else
      todo "cannot prove sudo on ${ALIAS}: its password is typed at the terminal, and this run has none. Re-run from an interactive shell"
    fi
  else
    todo "cannot prove login and sudo yet: the pinned host-key file is still missing"
  fi
elif [[ -f "$CRED_FILE" ]] && command -v ssh >/dev/null 2>&1 && require_pinned_known_hosts 2>/dev/null; then
  # A file whose only line has no trailing newline still holds the password:
  # read returns non-zero at the end of the file but keeps what it read.
  IFS= read -r _probe_pass < "$CRED_FILE" || [[ -n "$_probe_pass" ]] || _probe_pass=""
  _probe_from="the password in $(basename "$CRED_FILE")"
  [[ -n "$_probe_pass" ]] || todo "cannot prove sudo: $(basename "$CRED_FILE") is empty"
else
  todo "cannot prove login and sudo yet: the credential file or the pinned host-key file is still missing"
fi
if [[ -n "$_probe_pass" ]]; then
    # One session, the password as line one, exactly the wire pattern every
    # privileged step in this tree uses. `sudo -k` ignores any cached timestamp
    # so the host consumes precisely the line supplied.
    # ControlPath=none, because this check is worthless on a reused connection.
    #
    # OpenSSH shares connections when the operator's own configuration sets
    # ControlMaster and ControlPath: the first session opens a socket and later
    # ones ride it instead of authenticating again. Everywhere else in this tree
    # that is a harmless speed-up. Here it is the whole question, because this
    # step exists to prove that the key and the password work NOW. Riding a
    # socket opened before an account was retired, a key was withdrawn or a
    # password was rotated reports success on the strength of an authentication
    # that happened earlier, which is exactly the case an operator runs this to
    # rule out. Offboarding is where that matters most: it withdraws an
    # account's keys and then asks for proof that another account still works.
    #
    # ControlPath rather than ControlMaster: ControlMaster=no only declines to
    # BECOME a master, and still joins an existing socket. Setting the path to
    # none is what disables sharing for this connection.
    #
    # Scoped to this one call rather than added to the shared pin options, so
    # the deploy's several connections keep whatever sharing the operator has
    # configured. Nothing else in the tree is asking "is this credential live".
    if printf '%s\n' "$_probe_pass" \
        | ssh "${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10" \
            -o "ControlPath=none" "$ALIAS" \
            'sudo -k -S -p "" true' >/dev/null 2>&1; then
      ok "connected as the alias account and sudo accepted the password"
      # The alias reaching A host is not the alias reaching THIS environment's
      # host: a stanza pointing at the other one's address passes every check
      # above, and every later run would then act there under this label.
      # A plain assignment, never a prefix on the call: a prefix assignment on
      # a function is exported to every process that function starts.
      SUDO_PASS="$_probe_pass"; export -n SUDO_PASS
      if require_host_is "$ALIAS" "$TARGET" >/dev/null 2>&1; then
        ok "${ALIAS} reaches the host that records itself as ${TARGET}"
      else
        todo "${ALIAS} reaches a host that does not record itself as ${TARGET}. Check its HostName in ~/.ssh/config against the address Terraform gives for ${TARGET}; if that is right, the host's own record is missing, which bash scripts/set-host-env.sh --target ${TARGET} writes."
      fi
    else
      todo "could not connect to ${ALIAS} and run sudo. Either your SSH key is passphrase-protected and no agent is holding it, the host is unreachable, the key is not accepted, the pinned host key does not match, or ${_probe_from} is wrong. Check the passphrase case first, because it is the one that looks like a rejected key: run 'ssh-add -l' and, if it says the agent has no identities, run 'ssh-add' and try again. Otherwise run 'bash scripts/install-known-hosts.sh --target ${TARGET} --check'; if the pin is current, the password is the next thing to check."
    fi
fi
_probe_pass=""
unset _probe_pass

# ── The verdict ──────────────────────────────────────────────────────────────
echo ""
if (( TODO == 0 )); then
  echo "This workstation is ready to deploy to ${TARGET}."
  echo ""
  echo "Next, in order:"
  echo "  bash deploy_to_aws.sh --target ${TARGET} -n"
  echo "      # changes nothing; it does connect, to read the deployed schema,"
  echo "      # so this also proves your login"
  echo "  bash deploy_to_aws.sh --target ${TARGET}"
  echo "      # code-only by default; leaves the DB and media alone"
  exit 0
fi

echo "${TODO} thing(s) still to do, listed above as [TODO]." >&2
echo "None of them is a failure of this run: they are the steps that need you." >&2
echo "Fix them and run this again; it repeats nothing that is already done." >&2
exit 1
