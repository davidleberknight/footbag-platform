# shellcheck shell=bash
#
# Which credential a run uses, and nothing else.
#
# Staging's sudo passwords are filed, and each file holds one credential
# permanently: one for the shared account's sudo password, and one for the sudo
# password of the named account belonging to the person at the keyboard:
#
#   ~/AWS/AWS_OPERATOR.txt              shared account, staging
#   ~/AWS/DEV_TESTER_HOST.txt           your own account, staging
#
# Production's is never filed. It is typed at the terminal, at most once per
# run, by operator_password_acquire below, and a run that needs it in a child
# script sends it down a pipe. The typed confirmation on a production change
# proves that a person is present; typing the password as well proves it is a
# person who holds it, which a file on the workstation cannot. Staging keeps its
# files deliberately: its data is disposable, and typing a password on every
# staging run buys nothing.
#
# A named account is a dev-and-tester's, and a dev-and-tester is onboarded onto
# staging only, so there is no named account on production. An alias that
# connects to production as a named account is refused, because there is no
# password for that account to ask for.
#
# No file ever holds a different password at a different time, and that is the
# whole rule. A file whose meaning depends on when you look at it gives an
# operator nothing to check: the wrong password in the right file arrives as a
# sudo failure on the host, which reads as a broken account or a mistyped
# password and is neither, and nothing on the workstation says which credential
# the file is carrying today.
#
# Nothing selects between them by hand. The account the alias connects as is the
# selector, and the credential follows it. By default that is the shared account;
# a command run through scripts/as-dev-tester.sh --account <name> connects as the
# named account through the Match block onboarding writes, and the credential
# follows that too. No flag here chooses, and nothing has to be set up again in
# a new shell.
#
# This is its own file rather than part of the wire library because the rule is
# needed by entry points that open no wire: the deploy, the persona check and the
# workstation report all resolve a credential and none of them wants the wire
# library's connection options or its unconditional assignment of the
# accept-without-asking flag. It does take the terminal helpers, which only
# define functions when sourced, because the production password is a question
# asked at the terminal like any other.

# One run acts as one person. This half records which account the alias connects
# as; the half that resolves an AWS identity records who that turned out to be,
# and whichever of the two settles second compares them. Sourced here rather
# than in each caller because every host-touching run reaches this file, which
# is the same reason the credential rule itself lives here.
# shellcheck source=lib/dev-tester-identity-agreement.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/dev-tester-identity-agreement.sh"
# shellcheck source=lib/terminal.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/terminal.sh"

# The shared account. Every other name is a person, and a person's sudo password
# is their own, which is the distinction the rule turns on.
OPERATOR_SHARED_ACCOUNT="footbag"

# Set by operator_credential_select, read by its callers. NAME is the bare file
# name, FILE the absolute path, DISPLAY the tilde form that is pasteable into a
# command, and ACCOUNT the name the alias connects as. On production only
# ACCOUNT is set: no file holds that password, so a caller that tries to open
# FILE there fails rather than reading anything else.
OPERATOR_CREDENTIAL_ACCOUNT=""
OPERATOR_CREDENTIAL_NAME=""
OPERATOR_CREDENTIAL_FILE=""
OPERATOR_CREDENTIAL_DISPLAY=""

# operator_credential_file_for <account> <target>
# The naming rule alone, asked about an account the caller already knows rather
# than one read off an alias.
#
# Two callers need the same rule from different directions. Most runs are asking
# "which file holds the password for whoever this alias connects as", which is
# the function below. The provisioner is asking "which file should hold the
# password this account has just been given", and at that moment the alias still
# connects as somebody else, because the account being created is the one that
# does not exist yet. Both must produce the same name for the same account and
# environment, so there is one rule and this is it.
operator_credential_file_for() {
  local account="$1" target="$2" pair
  OPERATOR_CREDENTIAL_ACCOUNT=""
  OPERATOR_CREDENTIAL_NAME=""
  OPERATOR_CREDENTIAL_FILE=""
  OPERATOR_CREDENTIAL_DISPLAY=""

  case "$target" in
    staging|production) ;;
    *)
      echo "ERROR: the credential rule needs 'staging' or 'production', not '${target}'." >&2
      return 1
      ;;
  esac

  if [[ -z "$account" ]]; then
    echo "ERROR: the credential rule needs an account name to choose a file." >&2
    return 1
  fi

  if [[ "$account" == "$OPERATOR_SHARED_ACCOUNT" ]]; then
    pair="AWS_OPERATOR"
  else
    pair="DEV_TESTER_HOST"
    if [[ "$target" == "production" ]]; then
      echo "ERROR: '${account}' is a named account, and there is none on production:" >&2
      echo "       a named account is a dev-and-tester's, onboarded onto staging only, and" >&2
      echo "       the production alias connects as the shared account ${OPERATOR_SHARED_ACCOUNT}." >&2
      echo "       No credential file is chosen, and nothing is read in its place." >&2
      return 1
    fi
  fi
  OPERATOR_CREDENTIAL_ACCOUNT="$account"
  # Production's password is typed, never filed, so production names no file.
  [[ "$target" == "production" ]] && return 0
  OPERATOR_CREDENTIAL_NAME="${pair}.txt"
  OPERATOR_CREDENTIAL_FILE="${HOME}/AWS/${OPERATOR_CREDENTIAL_NAME}"
  OPERATOR_CREDENTIAL_DISPLAY="~/AWS/${OPERATOR_CREDENTIAL_NAME}"
  return 0
}

# operator_credential_select <alias> <target>
# Applies the rule above. Selects only: opening the file is the caller's, and
# for the callers that receive the password on stdin nobody opens it at all.
operator_credential_select() {
  local alias="$1" target="$2" user
  OPERATOR_CREDENTIAL_ACCOUNT=""
  OPERATOR_CREDENTIAL_NAME=""
  OPERATOR_CREDENTIAL_FILE=""
  OPERATOR_CREDENTIAL_DISPLAY=""

  # Refused before the alias is read, so a bad environment name fails on its own
  # terms rather than as a confusing lookup.
  case "$target" in
    staging|production) ;;
    *)
      echo "ERROR: the credential rule needs 'staging' or 'production', not '${target}'." >&2
      return 1
      ;;
  esac

  if ! command -v ssh >/dev/null 2>&1; then
    echo "ERROR: ssh is not installed, so the account '${alias}' connects as cannot be read." >&2
    echo "       That account is what picks the credential file, so nothing can be chosen." >&2
    return 1
  fi
  # `ssh -G` reports the effective configuration without opening a connection,
  # so this costs nothing and answers on a host that is down. It is also the
  # source require_ssh_alias reads, so the account and the hostname can never
  # come from two different places and disagree.
  user="$(ssh -G "$alias" 2>/dev/null | awk '/^user /{print $2}' | tail -1)"
  if [[ -z "$user" ]]; then
    echo "ERROR: could not read which account '${alias}' connects as." >&2
    echo "       'ssh -G ${alias}' printed no user line; check that ~/.ssh/config parses." >&2
    return 1
  fi

  # The naming rule itself, from the one place that holds it.
  operator_credential_file_for "$user" "$target" || return 1

  # The shared account is recorded like any other. It is a legitimate account to
  # connect as, and it is deliberately not exempt from the comparison: a run
  # acting on AWS as a named person while acting on the host as the shared
  # account is exactly the split that leaves one act recorded under two names.
  FOOTBAG_ACTING_ON_HOST_AS="$user"
  # Recorded and said out loud, never refused here: this function is a lookup,
  # and the workstation report calls it precisely to describe a machine whose
  # setup is half finished. The refusal belongs to the callers that are about to
  # act on the credential.
  dev_tester_identity_agreement_record
  return 0
}

# operator_credential_mode_ok <path>
# A sudo password readable by anything but its owner has already been exposed,
# and narrowing the mode afterwards undoes none of it: whatever could read the
# file has read it. So the refusal says rotate rather than chmod. Unreadable
# mode is a refusal too, because the alternative is a check that passes by
# failing to look.
operator_credential_mode_ok() {
  local path="$1" mode
  mode="$(stat -c '%a' "$path" 2>/dev/null || stat -f '%Lp' "$path" 2>/dev/null || true)"
  case "$mode" in
    600|400) return 0 ;;
    "")
      echo "ERROR: could not read the file mode of ${path}." >&2
      echo "       A credential whose permissions cannot be checked is not treated as safe." >&2
      return 1
      ;;
  esac
  echo "ERROR: ${path} is mode ${mode}; an operator credential must be 600 or 400." >&2
  echo "       Narrowing it now does not undo the exposure, because whatever could read" >&2
  echo "       it already could. Rotate the password, then write the new one into a file" >&2
  echo "       created under 'umask 077'." >&2
  return 1
}

# require_operator_credential <alias> <target>
# For the scripts that open the credential file themselves rather than having it
# piped in. Refuses by name when the selected file is missing, and never reaches
# for the other pair: a silent fallback would run a dev-and-tester's work under
# the shared account's credential, and nothing afterwards would say so.
#
# Staging only. Production's password is never filed, so a call naming
# production is the calling script's defect, refused here rather than reported
# as a missing file: that script takes the password from
# operator_password_acquire instead.
require_operator_credential() {
  local alias="$1" target="$2"
  if [[ "$target" == "production" ]]; then
    echo "ERROR: the production host sudo password is typed at the terminal, never read" >&2
    echo "       from a file, so there is no production credential file to open." >&2
    echo "       This is a defect in the calling script." >&2
    return 1
  fi
  operator_credential_select "$alias" "$target" || return 1
  if [[ ! -r "$OPERATOR_CREDENTIAL_FILE" ]]; then
    echo "ERROR: ${OPERATOR_CREDENTIAL_DISPLAY} is missing or unreadable." >&2
    echo "       '${alias}' connects as '${OPERATOR_CREDENTIAL_ACCOUNT}', whose sudo password" >&2
    echo "       lives in that one file. Nothing else is read in its place." >&2
    return 1
  fi
  operator_credential_mode_ok "$OPERATOR_CREDENTIAL_FILE" || return 1
  # This caller is about to open the credential and act, so a run naming two
  # different people stops here rather than shipping under one name and calling
  # AWS under another.
  dev_tester_identity_agreement_require || return 1
  echo "credential: ${OPERATOR_CREDENTIAL_DISPLAY} ('${alias}' connects as '${OPERATOR_CREDENTIAL_ACCOUNT}')" >&2
  return 0
}

# The production password once this run holds it, so it is asked for at most
# once however many steps need it. Never exported: a child that needs it is
# sent it down a pipe. A value inherited from the environment is dropped when
# this file is sourced and again before every use, because the password comes
# from the terminal or a calling run and ambient state decides nothing. A value
# set by an earlier call in this same shell survives the file being sourced a
# second time.
_operator_prod_pass_drop_inherited() {
  local decl
  decl="$(declare -p _FOOTBAG_PROD_PASS 2>/dev/null)" || return 0
  [[ "$decl" =~ ^declare\ -[a-zA-Z]*x ]] && unset _FOOTBAG_PROD_PASS
  return 0
}
_operator_prod_pass_drop_inherited

# Shell tracing is turned off as soon as this file is sourced, whatever the
# caller asked for: a traced run prints every expansion, the host password
# included, and a run's output is captured into logs. `set +x` also clears it
# from SHELLOPTS, so no script this one runs inherits it.
set +x
unset BASH_XTRACEFD

# The handoff marker a calling run set on this script's own call, moved out of
# the environment as soon as this file is sourced, so no script this one runs,
# and nothing those run, inherits it: only the call it was set on can honour it.
# It is held in a shell variable that is never exported, and an exported value
# of that variable inherited from outside is dropped, as the held password is.
# A second source of this file finds the environment already empty and keeps
# what the first one took.
_operator_handoff_take() {
  local decl
  if decl="$(declare -p _FOOTBAG_HANDOFF_MARK 2>/dev/null)" \
      && [[ "$decl" =~ ^declare\ -[a-zA-Z]*x ]]; then
    unset _FOOTBAG_HANDOFF_MARK
  fi
  if [[ -n "${FOOTBAG_HOST_PASSWORD_HANDOFF+set}" ]]; then
    _FOOTBAG_HANDOFF_MARK="$FOOTBAG_HOST_PASSWORD_HANDOFF"
    unset FOOTBAG_HOST_PASSWORD_HANDOFF
  fi
  return 0
}
_operator_handoff_take

# operator_password_handoff_refuse
# For an entry point a person types, which no run calls as a child: the
# production password must be typed here, so any handoff marker this run was
# started with is dropped, and said so, before anything is asked.
operator_password_handoff_refuse() {
  _operator_handoff_take
  if [[ -n "${_FOOTBAG_HANDOFF_MARK:-}" ]]; then
    echo "NOTE: this script takes the production host sudo password typed at the terminal" >&2
    echo "      only; the handoff marker it was started with is ignored." >&2
  fi
  unset _FOOTBAG_HANDOFF_MARK
  return 0
}

# operator_password_acquire <alias> [optional]
# Production only. Sets SUDO_PASS to the production host's sudo password,
# asking for it at most once per run.
#
# Where it comes from, in order:
#   1. A value this run already holds, from an earlier call.
#   2. A calling run that hands it on: the caller sets
#      FOOTBAG_HOST_PASSWORD_HANDOFF=1 on that one child call and pipes the
#      password as the first line of stdin. The parent already required a
#      terminal and asked, and many children run with their output captured,
#      so no terminal is required here. Stdin must be a pipe: a regular file
#      is what a redirected credential file looks like, and that is refused.
#   3. Otherwise the person at the terminal types it, read silently from the
#      terminal device and never from stdin, which may be carrying something
#      else. A run with no terminal is refused rather than left waiting.
#
# The marker was taken out of the environment when this file was sourced, and
# the first call consumes it whatever happens. A marker with stdin on the
# terminal is a value left in the operator's shell rather than a caller handing
# anything on, so it is ignored and the password is asked for.
#
# With "optional", a person who answers with nothing, or a run with no terminal
# to ask on, is not an error: it returns 3 holding nothing and prints nothing,
# and the caller says what it goes without.
#
# Callers hold SUDO_PASS for their own host: host_address_for saves and
# restores it, which is why the held value lives in its own variable and
# SUDO_PASS is never read back as the source.
operator_password_acquire() {
  local alias="${1:-}" optional="${2:-}" marker="" pass=""
  _operator_handoff_take
  marker="${_FOOTBAG_HANDOFF_MARK:-}"
  unset _FOOTBAG_HANDOFF_MARK
  if [[ -z "$alias" ]]; then
    echo "ERROR: operator_password_acquire needs the ssh alias. This is a defect in the" >&2
    echo "       calling script." >&2
    return 1
  fi
  operator_credential_select "$alias" production || return 1
  dev_tester_identity_agreement_require || return 1
  _operator_prod_pass_drop_inherited
  export -n SUDO_PASS

  if [[ -n "${_FOOTBAG_PROD_PASS:-}" ]]; then
    SUDO_PASS="$_FOOTBAG_PROD_PASS"
    return 0
  fi

  if [[ "$marker" == "1" && ! -t 0 ]]; then
    if [[ ! -p /dev/stdin ]]; then
      echo "ERROR: the calling run says it is handing on the production host sudo" >&2
      echo "       password, but stdin is not a pipe, so it was not handed on. Nothing" >&2
      echo "       was read. This is a defect in the calling script." >&2
      return 1
    fi
    IFS= read -r pass || [[ -n "$pass" ]] || pass=""
    if [[ -z "$pass" ]]; then
      echo "ERROR: the calling run handed on an empty production host sudo password." >&2
      return 1
    fi
    echo "credential: handed on by the calling run" >&2
  else
    if ! terminal_present; then
      [[ "$optional" == optional ]] && return 3
      echo "ERROR: the production host sudo password is typed at the terminal, and this" >&2
      echo "       run has none. Run it from a terminal; no file and no variable stands" >&2
      echo "       in for the typed password." >&2
      return 1
    fi
    tty_discard_pending
    printf 'Host sudo password for footbag-production: ' >&2
    if ! IFS= read -rs pass </dev/tty && [[ -z "$pass" ]]; then
      echo "" >&2
      [[ "$optional" == optional ]] && return 3
      echo "ERROR: could not read the production host sudo password from the terminal." >&2
      return 1
    fi
    echo "" >&2
    if [[ -z "$pass" ]]; then
      [[ "$optional" == optional ]] && return 3
      echo "ERROR: the production host sudo password was empty; nothing goes ahead on it." >&2
      return 1
    fi
    echo "credential: typed at the terminal" >&2
  fi
  _FOOTBAG_PROD_PASS="$pass"
  SUDO_PASS="$_FOOTBAG_PROD_PASS"
  return 0
}
