# shellcheck shell=bash
#
# One wire for every privileged step an operator script runs against a deployed
# host, so the scripts that touch /srv/footbag/env do not each carry their
# own copy of it. The companion file host-env-expectations.sh states what the
# operator-owned values should be; this one states how they travel.
#
# The wire is the pattern scripts/install-cwagent-staging.sh models: the sudo
# password is line one of the ssh stdin stream, the values the remote body needs
# follow as shell-quoted assignments emitted by printf (a bash builtin, so no
# fork and no argv), and the body itself is cat'd onto the same stream. Remote
# sudo consumes the password line and bash inherits the rest.
#
#   { printf '%s\n' "$SUDO_PASS"
#     printf 'VAR=%q\n' "$VALUE"
#     cat "$REMOTE_HALF"
#   } | ssh "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash'
#
# Nothing secret reaches any process's argument list on either machine, and no
# terminal is involved, so every one of these steps is scriptable and testable
# rather than something an operator has to sit and type a password into.
#
# -k invalidates any cached sudo timestamp first. Without it, a host where the
# operator recently used sudo would have sudo consume no stdin line at all, and
# the password would fall through to whatever reads stdin next -- into bash as a
# command here, or into the target file where the consumer is a file writer.
# That fall-through is the leak this project already reverted a change over; -k
# closes it rather than relying on the timestamp having expired.
#
# The file content itself travels base64-encoded on a single line between
# sentinels. The remote body writes progress to stderr and only the payload to
# stdout, so a diagnostic can never be mistaken for part of the env file, and a
# value containing newlines or quotes survives the round trip unchanged.

HOST_ENV_PATH_DEFAULT="/srv/footbag/env"

HOST_ENV_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=ssh-known-hosts.sh
source "${HOST_ENV_LIB_DIR}/ssh-known-hosts.sh"
# shellcheck source=terminal.sh
source "${HOST_ENV_LIB_DIR}/terminal.sh"
# Which credential a run uses: a staging file, or the production password typed
# once per run. Its own file, because the same rule is needed by entry points
# that open no wire and must not inherit this one's connection options or its
# unconditional flag assignments.
# shellcheck source=operator-credential.sh
source "${HOST_ENV_LIB_DIR}/operator-credential.sh"

# The host is verified against the operator's pinned host-key file and an
# unrecognized key aborts before the pipe opens, which is what keeps the sudo
# password on line one from reaching a substituted host; ConnectTimeout fails
# fast on a dead target; ServerAliveInterval keeps the pipe alive across NAT
# idle timeouts, and with ServerAliveCountMax ends a session whose host has
# stopped answering after a minute. Same set the deploy scripts use.
#
# Filled on first use rather than at source time: several consumers offer a
# dry-run that opens no connection, and those must still run on a workstation
# that has no pin installed.
HOST_SSH_OPTS=()

# require_host_ssh_opts
# Resolves the pinned host-key file and builds the connection options. Every
# function here that opens a connection calls it first, so a missing pin stops
# the step rather than downgrading it.
require_host_ssh_opts() {
  [[ ${#HOST_SSH_OPTS[@]} -gt 0 ]] && return 0
  require_pinned_known_hosts || return 1
  HOST_SSH_OPTS=("${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10" -o "ServerAliveInterval=15" -o "ServerAliveCountMax=4")
  return 0
}

# warn_switch_held <output of runtime-pause-remote.sh>
# A runtime switch is written even while a restore or a deploy holds the host,
# because an emergency stop is never refused. That operation may replace the
# database the switch went into, so the operator is told to read it again.
warn_switch_held() {
  local holder
  holder="$(sed -n 's/^SWITCH_HELD_BY=//p' <<< "$1" | tail -1)"
  [[ -z "$holder" ]] || echo "WARNING: ${holder} is running on this host and may replace the database this was written to. When it ends, check with --status and set it again if it was lost." >&2
}

HOST_ENV_READ_HALF="${HOST_ENV_LIB_DIR}/../internal/host-env-read-remote.sh"
HOST_ENV_WRITE_HALF="${HOST_ENV_LIB_DIR}/../internal/host-env-write-remote.sh"
HOST_IDENTITY_HALF="${HOST_ENV_LIB_DIR}/../internal/host-identity-remote.sh"

# The client require_host_is connects with, and the one a caller's own wire
# should use, so the identity check and the run go through one client and the
# check cannot be answered by a host the run then does not reach. A script with
# its own seam points this at the same substitute after sourcing.
#
# Test seam (CI only; operators never set this): FOOTBAG_HOST_SSH_BIN replaces
# the client, and says so on stderr every run, because a run through a stand-in
# proves nothing about any host. A generic name such as HOST_SSH_BIN is not read
# from the environment, so an unrelated export cannot reroute a run unannounced.
HOST_SSH_BIN="${FOOTBAG_HOST_SSH_BIN:-ssh}"
if [[ -n "${FOOTBAG_HOST_SSH_BIN:-}" ]]; then
  echo "NOTE: using a stand-in for the ssh client (FOOTBAG_HOST_SSH_BIN); this run proves nothing about any host." >&2
fi

# host_ssh_failure_causes <alias> <status> <env-path>
# Explains a failed privileged session by who failed. ssh exits 255 when it
# fails itself, before anything ran on the host: an address the firewall does
# not admit times out exactly like a host that is down, and blaming the sudo
# password for either sends the operator to the wrong place. Any other status is
# the remote command's, so the host was reached and the causes are on it.
#
# Which of those it is gets asked of the live firewall rather than listed: the
# allow-list script's read-only check prints a banner naming this machine's
# address and the command that admits it, or says the address is admitted, so
# the cause is the host or the alias. Only when the check cannot tell are the
# causes listed.
host_ssh_failure_causes() {
  local alias="$1" status="$2" env_path="$3" target="<staging|production>"
  [[ "$alias" =~ ^footbag-(staging|production)$ ]] && target="${BASH_REMATCH[1]}"
  if [[ "$status" == 255 ]]; then
    echo "       ${alias} could not be reached: ssh itself failed, so nothing ran on" >&2
    echo "       the host, and ssh's own message above says how." >&2
    host_ssh_address_verdict "$target"
    case "$HOST_SSH_ADDRESS_RC" in
      1) return 0 ;;
      0)
        echo "       The firewall admits this machine's address, so the allow-list is" >&2
        echo "       not the cause: the host is not answering on SSH, or the alias" >&2
        echo "       names the wrong address." >&2
        return 0
        ;;
    esac
    echo "       Whether this machine's address is on the allow-list could not be" >&2
    echo "       read, so the causes are: the address is not on the host's SSH" >&2
    echo "       allow-list (add it with" >&2
    echo "       bash scripts/authorize-operator-address.sh --target ${target});" >&2
    echo "       the host is down; the alias names the wrong address." >&2
  elif [[ "$target" == production ]]; then
    echo "       Causes: wrong sudo password typed or handed on;" >&2
    echo "       the operator account lacks sudo on the host; ${env_path} absent." >&2
  else
    echo "       Causes: wrong sudo password on line 1 of the credential file;" >&2
    echo "       the operator account lacks sudo on the host; ${env_path} absent." >&2
  fi
}

# host_ssh_address_verdict <target>
# Runs the allow-list script's --check for <target> and sets
# HOST_SSH_ADDRESS_RC to its exit: 0 admitted, 1 not admitted (the check has
# printed the banner), anything else could not tell. Its report goes to a
# private file, because its outcome explains this failure rather than being a
# second one, and stdin is closed to it so it can never consume a credential.
#
# Not asked when the ssh client is a stand-in, since the real firewall says
# nothing about a host that does not exist. Test seam (CI only; operators never
# set this): FOOTBAG_ADDRESS_CHECK_CMD replaces the check, and says so.
HOST_SSH_ADDRESS_RC=""
host_ssh_address_verdict() {
  local target="$1" report rc=0
  local -a check=(bash "${HOST_ENV_LIB_DIR}/../authorize-operator-address.sh")
  HOST_SSH_ADDRESS_RC=""
  [[ "$target" == staging || "$target" == production ]] || return 0
  if [[ -n "${FOOTBAG_ADDRESS_CHECK_CMD:-}" ]]; then
    echo "NOTE: the SSH allow-list check is a stand-in (FOOTBAG_ADDRESS_CHECK_CMD); it proves nothing about the firewall." >&2
    check=("$FOOTBAG_ADDRESS_CHECK_CMD")
  elif [[ -n "${FOOTBAG_HOST_SSH_BIN:-}" ]]; then
    return 0
  fi
  report="$(mktemp)" || return 0
  echo "       Checking this machine's address against the live firewall" >&2
  echo "       (a few seconds):" >&2
  # Shown as it is printed, so the wait never looks like a hang. The filter runs
  # beside the check rather than after it in a pipeline, so the check's status
  # is read directly whatever the caller's pipefail setting, and it is waited
  # for so nothing it prints lands after the lines below.
  # Opened on its own descriptor because that is what gives its process id to
  # wait on; one attached to the check's redirect sets none.
  local fd filter
  exec {fd}> >(host_ssh_address_said)
  filter=$!
  FOOTBAG_CR_REPORT_TO="$report" "${check[@]}" --target "$target" --check \
    < /dev/null > /dev/null 2>&"$fd" || rc=$?
  exec {fd}>&-
  # The filter's own exit: 1 means it had no line to pass on, which is fine.
  wait "$filter" || [[ $? == 1 ]]
  rm -f -- "$report"
  HOST_SSH_ADDRESS_RC="$rc"
  return 0
}

# host_ssh_address_said
# What the check prints, line by line as it arrives, without the two lines its
# nested report adds: the marked problem line and the tally saying the problem
# is listed by the run that started it. Neither is true here, since that private
# report is discarded once its exit is read, and the banner already says
# everything they would.
host_ssh_address_said() {
  grep --line-buffered -v -e '^---FOOTBAG-PROBLEM--- ' \
    -e '; listed in the closing report of the run that started it ====$' >&2
}

# Set by require_host_is to the address the confirmed host records; declared
# here so a script reading it is safe under `set -u` on a path that never asked.
HOST_PUBLIC_BASE_URL=""
HOST_SMOKE_BASE_URL=""
HOST_ADDRESS=""

# Set by require_operator_stdin, read by every function that opens a pipe. One
# credential line serves any number of ssh invocations, which a single shared
# stdin could not: the first consumer would drain it.
SUDO_PASS=""

# require_operator_stdin <invocation-example> <alias> <target>
# Refuses an interactive stdin rather than hanging on a password nobody is going
# to type, and names the exact form to re-run with.
#
# What it does NOT do, stated plainly because the guarantee is easy to overread:
# the password arrives on stdin, so this never opens the credential file and
# cannot tell which one the operator redirected in. It selects, names and refuses
# on absence; whether the named file is the one that was piped is the caller's to
# get right, which is why the selected name is printed on every run.
require_operator_stdin() {
  local invocation="$1" alias="${2:-}" target="${3:-}"
  if [[ -z "$alias" || -z "$target" ]]; then
    echo "ERROR: require_operator_stdin needs the ssh alias and the target as well as the" >&2
    echo "       invocation example; without the alias there is no account to pick a" >&2
    echo "       credential file from. This is a defect in the calling script." >&2
    return 1
  fi
  # Production's password is typed at the terminal or handed on by a calling
  # run, never redirected from a file, so it takes the shared acquisition.
  if [[ "$target" == "production" ]]; then
    operator_password_acquire "$alias"
    return
  fi
  operator_credential_select "$alias" "$target" || return 1
  local cred="$OPERATOR_CREDENTIAL_DISPLAY"
  if [[ -t 0 ]]; then
    echo "ERROR: must receive the host sudo password on stdin." >&2
    echo "       Run via: < ${cred} bash ${invocation}" >&2
    return 1
  fi
  IFS= read -r SUDO_PASS || true
  if [[ -z "$SUDO_PASS" ]]; then
    echo "ERROR: the first line of stdin was empty; expected the host sudo password." >&2
    echo "       Run via: < ${cred} bash ${invocation}" >&2
    return 1
  fi
  echo "credential: expecting ${cred} ('${alias}' connects as '${OPERATOR_CREDENTIAL_ACCOUNT}'); what arrived on stdin is not checked against it" >&2
  return 0
}

# require_ssh_alias <alias>
# Fails with a plain message on a workstation without the deploy alias, rather
# than surfacing a raw ssh resolution error part-way through a run.
require_ssh_alias() {
  local alias="$1" resolved
  resolved="$(ssh -G "$alias" 2>/dev/null | grep '^hostname ' | tail -1 | cut -d' ' -f2)"
  if [[ -z "$resolved" || "$resolved" == "$alias" ]]; then
    echo "ERROR: SSH alias '${alias}' is not configured; these scripts are operator-only." >&2
    echo "       Add the deploy alias stanza to ~/.ssh/config." >&2
    return 1
  fi
  return 0
}

# host_env_fetch <alias> <env-dest> [report-dest] [env-path]
# Reads the root-owned env file down and decodes it into <env-dest> at mode
# 0600. When <report-dest> is given, the remote body also collects the host
# report (backup timer state and running containers) and it is decoded there.
# Nothing is left behind on the host: the body writes no file, so there is no
# staged copy to shred and no cleanup for a crash to skip.
host_env_fetch() {
  local alias="$1" env_dest="$2" report_dest="${3:-}" env_path="${4:-$HOST_ENV_PATH_DEFAULT}"
  local stream want_report="no" status=0
  [[ -n "$report_dest" ]] && want_report="yes"

  [[ -r "$HOST_ENV_READ_HALF" ]] || {
    echo "ERROR: missing remote half: $HOST_ENV_READ_HALF" >&2
    return 1
  }

  require_host_ssh_opts || return 1

  # The returned stream is held in a variable, never a temp file. It carries the
  # host's entire secret set in base64, and a file holding that would need a
  # trap to survive an interrupt -- a trap this function cannot set without
  # clobbering its caller's. Process memory needs no cleanup and cannot be left
  # behind by a signal.
  stream="$(
        {
          printf '%s\n' "$SUDO_PASS"
          printf 'HOST_ENV_PATH=%q\n'    "$env_path"
          printf 'WANT_HOST_REPORT=%q\n' "$want_report"
          cat "$HOST_ENV_READ_HALF"
        } | ssh "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash'
      )" || status=$?
  if [[ "$status" != 0 ]]; then
    echo "ERROR: could not read ${env_path} from ${alias}." >&2
    host_ssh_failure_causes "$alias" "$status" "$env_path"
    return 1
  fi

  host_env_decode_section "$stream" ENV "$env_dest" || return 1

  # What the host held at the moment it was read, which host_env_install
  # requires back so it can refuse to overwrite a file that has changed since.
  # Taken from the decoded copy rather than asked of the host separately: this
  # IS the content that arrived, so a digest of it cannot disagree with what the
  # caller is about to edit.
  HOST_ENV_FETCHED_SHA256="$(sha256sum < "$env_dest" | cut -d' ' -f1)"

  if [[ -n "$report_dest" ]]; then
    host_env_decode_section "$stream" REPORT "$report_dest" || return 1
  fi
  return 0
}

# require_host_is <alias> <target> [env-path]
# Refuses unless the host the alias reaches records itself as <target>. On
# success HOST_PUBLIC_BASE_URL holds the address the host records it serves
# (its PUBLIC_BASE_URL), HOST_SMOKE_BASE_URL the address its smoke checks read
# (its SMOKE_BASE_URL), and HOST_SES_ADAPTER and HOST_PAYMENT_ADAPTER what its
# mail and payment adapters are set to; each is empty when the host records
# none.
#
# The label an operator types and the host a connection lands on are two facts,
# and a run that trusts the first acts on whatever the second turns out to be: a
# restore labelled staging that reached the production host replaced the
# production database and skipped the production confirmation, because every
# guard asked the label. The host's own env file records which environment it
# is, so the host is asked, before the run changes or reports anything.
#
# An unrecorded host is refused, not passed. The first bring-up step records the
# value, so a host without it is one that step has not reached, and a check that
# waved it through would protect every host except the newly built one, which is
# exactly where a wrong address in an operator's ssh config goes unnoticed.
#
# Only those values cross the wire; the env file's secrets stay on the host.
# The remote command names the question as the body's first argument, which the
# body ignores; it is there so the request is recognisable on the command line
# alone, which is what a test's stand-in for ssh reads to answer it.
require_host_is() {
  local alias="$1" target="$2" env_path="${3:-$HOST_ENV_PATH_DEFAULT}" stream recorded status=0
  if [[ -z "$alias" || -z "$target" ]]; then
    echo "ERROR: require_host_is needs the ssh alias and the target. This is a defect in" >&2
    echo "       the calling script." >&2
    return 1
  fi
  [[ -r "$HOST_IDENTITY_HALF" ]] || {
    echo "ERROR: missing remote half: $HOST_IDENTITY_HALF" >&2
    return 1
  }
  require_host_ssh_opts || return 1

  stream="$(
        {
          printf '%s\n' "$SUDO_PASS"
          printf 'HOST_ENV_PATH=%q\n' "$env_path"
          cat "$HOST_IDENTITY_HALF"
        } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash -s footbag-host-identity'
      )" || status=$?
  if [[ "$status" != 0 ]]; then
    echo "ERROR: could not ask ${alias} which environment it is." >&2
    host_ssh_failure_causes "$alias" "$status" "$env_path"
    return 1
  fi
  if ! grep -q '^---FOOTBAG-HOST-ENV---$' <<< "$stream"; then
    echo "ERROR: ${alias} returned no answer to which environment it is." >&2
    return 1
  fi
  recorded="$(grep -A1 '^---FOOTBAG-HOST-ENV---$' <<< "$stream" | tail -1)"
  [[ "$recorded" == ---FOOTBAG-* ]] && recorded=""
  # The address the host says it serves, for the checks that load its pages.
  # Read here because the host it belongs to is the one this function confirms.
  HOST_PUBLIC_BASE_URL=""
  if grep -q '^---FOOTBAG-HOST-URL---$' <<< "$stream"; then
    HOST_PUBLIC_BASE_URL="$(grep -A1 '^---FOOTBAG-HOST-URL---$' <<< "$stream" | tail -1)"
    [[ "$HOST_PUBLIC_BASE_URL" == ---FOOTBAG-* ]] && HOST_PUBLIC_BASE_URL=""
  fi
  # The address a deploy's smoke checks read, which differs from the base
  # address only while the host is given www before www reaches the platform.
  # Empty when the host records none.
  HOST_SMOKE_BASE_URL=""
  if grep -q '^---FOOTBAG-HOST-SMOKE-URL---$' <<< "$stream"; then
    HOST_SMOKE_BASE_URL="$(grep -A1 '^---FOOTBAG-HOST-SMOKE-URL---$' <<< "$stream" | tail -1)"
    [[ "$HOST_SMOKE_BASE_URL" == ---FOOTBAG-* ]] && HOST_SMOKE_BASE_URL=""
  fi
  # Whether the host's mail and payments are armed, for a run that would bring
  # a database up there. Empty when the host records none.
  HOST_SES_ADAPTER=""
  if grep -q '^---FOOTBAG-HOST-SES-ADAPTER---$' <<< "$stream"; then
    HOST_SES_ADAPTER="$(grep -A1 '^---FOOTBAG-HOST-SES-ADAPTER---$' <<< "$stream" | tail -1)"
    [[ "$HOST_SES_ADAPTER" == ---FOOTBAG-* ]] && HOST_SES_ADAPTER=""
  fi
  HOST_PAYMENT_ADAPTER=""
  if grep -q '^---FOOTBAG-HOST-PAYMENT-ADAPTER---$' <<< "$stream"; then
    HOST_PAYMENT_ADAPTER="$(grep -A1 '^---FOOTBAG-HOST-PAYMENT-ADAPTER---$' <<< "$stream" | tail -1)"
    [[ "$HOST_PAYMENT_ADAPTER" == ---FOOTBAG-* ]] && HOST_PAYMENT_ADAPTER=""
  fi

  if [[ -z "$recorded" ]]; then
    echo "ERROR: ${alias} records no FOOTBAG_ENV in ${env_path}, so it cannot confirm it is ${target}." >&2
    echo "       Record it first: bash scripts/set-host-env.sh --target ${target}" >&2
    return 1
  fi
  if [[ "$recorded" != "$target" ]]; then
    echo "ERROR: ${alias} records FOOTBAG_ENV=${recorded}, but this run is --target ${target}." >&2
    echo "       Nothing was changed. Check the HostName for ${alias} in ~/.ssh/config." >&2
    return 1
  fi
  echo "    host confirmed: ${alias} records FOOTBAG_ENV=${recorded}" >&2
  return 0
}

# host_address_for <target>
# The address <target>'s host records it serves (its PUBLIC_BASE_URL), asked of
# that host once it confirms it is <target>. Sets HOST_ADDRESS, without a
# trailing slash.
#
# For a run that needs an environment's address without otherwise acting on its
# host: a check that loads its pages, a registration that points a vendor at it,
# or a production deploy verifying staging first. The address is the host's own
# record because that is what the site actually serves under, and a value taken
# from anywhere else (a typed flag, an exported variable, another tree's output)
# can name a site other than the one the label means.
#
# Staging's password is read from the credential file the shared rule selects
# for the account the alias connects as, never from stdin, so it works beside a
# caller that already holds another host's password there. Production's comes
# from the shared acquisition, which asks at the terminal at most once per run.
# The caller's SUDO_PASS, HOST_PUBLIC_BASE_URL and HOST_SMOKE_BASE_URL are left
# exactly as they were.
host_address_for() {
  local target="$1" alias="footbag-${1:-}" pass="" rc=0
  local saved_pass="$SUDO_PASS" saved_url="$HOST_PUBLIC_BASE_URL" saved_smoke="$HOST_SMOKE_BASE_URL"
  HOST_ADDRESS=""
  if [[ -z "$target" ]]; then
    echo "ERROR: host_address_for needs a target. This is a defect in the calling script." >&2
    return 1
  fi
  if [[ "$target" == "production" ]]; then
    operator_password_acquire "$alias" || { SUDO_PASS="$saved_pass"; return 1; }
    pass="$SUDO_PASS"
    SUDO_PASS="$saved_pass"
  else
    require_operator_credential "$alias" "$target" || return 1
    IFS= read -r pass < "$OPERATOR_CREDENTIAL_FILE" || true
    if [[ -z "$pass" ]]; then
      echo "ERROR: the first line of ${OPERATOR_CREDENTIAL_DISPLAY} is empty; expected the ${target} host sudo password." >&2
      return 1
    fi
  fi
  require_ssh_alias "$alias" || return 1
  SUDO_PASS="$pass"
  require_host_is "$alias" "$target" || rc=1
  # Taken only from a host that confirmed it is the target: a refused host's
  # address is the other environment's, and must not reach the caller.
  (( rc == 0 )) && HOST_ADDRESS="${HOST_PUBLIC_BASE_URL%/}"
  SUDO_PASS="$saved_pass"
  HOST_PUBLIC_BASE_URL="$saved_url"
  HOST_SMOKE_BASE_URL="$saved_smoke"
  (( rc == 0 )) || return 1
  if [[ -z "$HOST_ADDRESS" ]]; then
    echo "ERROR: ${alias} records no PUBLIC_BASE_URL, so there is no ${target} address to use." >&2
    echo "       The deploy syncs it from Terraform: deploy ${target}, then re-run." >&2
    return 1
  fi
  return 0
}

# host_env_decode_section <stream> <ENV|REPORT> <dest>
# The payload is the single base64 line following its sentinel. An empty payload
# line is a legitimate result: a host env file can be zero bytes, and reporting
# that as "no payload" would send the operator hunting for a transport fault
# that did not happen. A missing sentinel is the real failure.
host_env_decode_section() {
  local stream="$1" name="$2" dest="$3" encoded
  if ! grep -q "^---FOOTBAG-${name}-B64---\$" <<< "$stream"; then
    echo "ERROR: the host returned no ${name} section." >&2
    return 1
  fi
  encoded="$(grep -A1 "^---FOOTBAG-${name}-B64---\$" <<< "$stream" | tail -1)"
  [[ "$encoded" == "---FOOTBAG-${name}-B64---" ]] && encoded=""
  umask 077
  if ! printf '%s' "$encoded" | base64 -d > "$dest"; then
    echo "ERROR: the ${name} payload from the host did not decode." >&2
    return 1
  fi
  chmod 600 "$dest"
  return 0
}

# host_env_install <alias> <local-file> <env-path> <expected-sha256>
# Installs <local-file> as the host env file, root:root mode 0600. The content
# rides the same pipe as an assignment, so there is no scp, no host-side temp
# path for the caller to name, and no backup copy: a backup is a second, staler
# copy of the whole secret set sitting at rest for as long as nobody deletes it,
# and the file is re-derivable from the parameter store by a deploy.
#
# <env-path> may be empty for the default. <expected-sha256> is required and is
# what host_env_fetch left in HOST_ENV_FETCHED_SHA256.
#
# WHY THE DIGEST IS REQUIRED RATHER THAN OPTIONAL.
#
# Every write here is the back half of a read-modify-write. As an unconditional
# whole-file replacement, with no re-read and no comparison, nothing could
# notice the host's copy had moved on. The second writer that makes this
# reachable is not another person, it is the deploy: its root half rewrites
# /srv/footbag/env around thirty times, seeding values and syncing about twenty
# of them from the parameter store. So one operator alone can do it. Fetch the
# file, let a deploy run, install the edited copy, and everything the deploy
# wrote is gone with nothing errored and nothing said.
#
# A backup copy would be the other way to make that recoverable, and it is
# deliberately not the answer: it would leave a second, staler copy of the whole
# secret set at rest. Refusing the write costs nothing and loses nothing.
#
# Optional would not have closed it. A caller that forgets the digest is exactly
# a caller in the state this exists to catch, so a missing digest is a refusal.
host_env_install() {
  local alias="$1" src="$2" env_path="${3:-$HOST_ENV_PATH_DEFAULT}" expect_sha="${4:-}" encoded

  [[ -r "$src" ]] || { echo "ERROR: cannot read $src" >&2; return 1; }
  if [[ -z "$expect_sha" ]]; then
    echo "ERROR: host_env_install needs the digest the file carried when it was read." >&2
    echo "       Pass \$HOST_ENV_FETCHED_SHA256 from the host_env_fetch that" >&2
    echo "       produced ${src}. Without it this write cannot tell whether the" >&2
    echo "       host's copy has changed since, and a deploy in between would be" >&2
    echo "       silently overwritten." >&2
    return 1
  fi
  [[ -r "$HOST_ENV_WRITE_HALF" ]] || {
    echo "ERROR: missing remote half: $HOST_ENV_WRITE_HALF" >&2
    return 1
  }

  require_host_ssh_opts || return 1

  encoded="$(base64 -w0 < "$src")"

  if ! {
        printf '%s\n' "$SUDO_PASS"
        printf 'HOST_ENV_PATH=%q\n' "$env_path"
        printf 'EXPECT_SHA256=%q\n' "$expect_sha"
        printf 'NEW_ENV_B64=%q\n'   "$encoded"
        cat "$HOST_ENV_WRITE_HALF"
      } | ssh "${HOST_SSH_OPTS[@]}" "$alias" 'sudo -k -S -p "" bash'; then
    echo "ERROR: could not install ${env_path} on ${alias}." >&2
    return 1
  fi
  return 0
}

# host_env_mask <file>
# Prints the file with every secret-bearing value replaced by asterisks, for
# showing an operator a diff of the host env file.
#
# It masks on the key name rather than on the lines being changed, because the
# hazard is the lines that are NOT changing: diff prints up to three unchanged
# neighbours around every hunk, and an append at the end of the file prints the
# file's last three lines. A script that masks only its own key still prints
# whichever secrets happen to sit next to it. Every secret-bearing name in the
# runtime config carries SECRET or KEY, which is what this matches.
host_env_mask() {
  sed -E 's/^([A-Za-z_][A-Za-z0-9_]*(SECRET|KEY)[A-Za-z0-9_]*)=.*/\1=********/' "$1"
}

# tfvars_mask <file>
# Masks the shared secret inside a webhook URL, leaving the rest of the URL
# readable so the operator can still check the host and route in a diff.
#
# The host env mask cannot be reused here: it keys on SECRET or KEY appearing in
# the variable's NAME, and a variable whose name carries neither would have its
# key printed in full. Here the secret is in the value's query string instead of
# the whole value, which is why this masks a pattern rather than a line.
#
# No variable in either tree needs this today: the feed URLs it was written for
# were retired with the webhook transport. It stays because the failure it
# prevents is silent and the cost of keeping it is a regex.
tfvars_mask() {
  sed -E 's/([?&]key=)[A-Za-z0-9._~-]+/\1********/g' "$1"
}

# resolve_tfvars_target <path> <repo-root>
# Prints the real path to write a values file at, after proving git will not
# pick it up. Creates it at mode 0600 when absent.
#
# The only thing that matters here is that a live value cannot be
# committed. That is decided by gitignore, not by where the file lives: a path
# outside the repository is unreachable by git, and a path inside it is safe
# exactly when `git check-ignore` claims it. `*.tfvars` is ignored, so the
# ordinary in-tree location is fine.
#
# This deliberately does NOT require the maintainers' private checkout. Some
# machines symlink these files there; a machine with only a local credential
# file is a supported configuration and must be able to run this, so a symlink
# is followed where one exists and never demanded.
resolve_tfvars_target() {
  local path="$1" repo_root="$2" resolved

  if [[ -L "$path" && ! -e "$path" ]]; then
    echo "ERROR: $path is a symlink pointing at nothing." >&2
    echo "       Restore its target, or pass --tfvars with a path that exists." >&2
    return 1
  fi

  if [[ ! -e "$path" ]]; then
    # Terraform needs the assignment to live somewhere; refusing here would
    # leave an operator with a correct key and nowhere to put it.
    umask 077
    if ! : > "$path" 2>/dev/null; then
      echo "ERROR: $path does not exist and could not be created." >&2
      return 1
    fi
    echo "    created $path" >&2
  fi

  resolved="$(readlink -f "$path")"
  if [[ -z "$resolved" || ! -f "$resolved" ]]; then
    echo "ERROR: $path does not resolve to a file." >&2
    return 1
  fi

  case "$resolved" in
    "$repo_root"/*)
      if ! git -C "$repo_root" check-ignore -q "$resolved" 2>/dev/null; then
        echo "ERROR: $resolved is inside this repository and git does not ignore it." >&2
        echo "       A values file is gitignored by design, and the callers of this" >&2
        echo "       helper write live account facts into one. Writing where git can" >&2
        echo "       pick it up is how such a value gets committed. Point --tfvars at" >&2
        echo "       an ignored path (*.tfvars is ignored) or at one outside the tree." >&2
        return 1
      fi
      ;;
  esac

  printf '%s' "$resolved"
}

# tfvars_replace <values-file>
# Replaces the values file's whole content with what arrives on stdin, so that
# either the old file or the complete new one is there afterwards, never a part.
#
# A values file is usually a link into the private operations checkout, so the
# rename lands on the path the link resolves to and the link itself is never
# replaced: renaming onto the link would leave a plain file in this tree and
# the private copy unchanged. Writing through the link with a redirection keeps
# the link but truncates the live file first, so a run stopped in the middle of
# the write leaves the operator's values file cut short. Here the new content
# goes to a temporary file beside the real one (same directory, so the rename is
# atomic), takes the real file's mode, and is renamed over it only once stdin
# has ended. The temporary file is removed on every exit, an interrupt included.
#
# The caller hands over content it has already built in full; content still
# being produced when the run is stopped would be renamed into place short.
tfvars_replace() {
  local path="$1" real
  real="$(readlink -f -- "$path")" || real=""
  if [[ -z "$real" || ! -f "$real" ]]; then
    echo "ERROR: ${path} does not resolve to a file; the values file was not written." >&2
    return 1
  fi
  (
    tmp=""
    trap '[[ -z "$tmp" ]] || rm -f -- "$tmp"' EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    tmp="$(mktemp "$(dirname -- "$real")/.$(basename -- "$real").XXXXXX")" || exit 1
    cat > "$tmp" || exit 1
    chmod --reference="$real" -- "$tmp" || exit 1
    mv -f -- "$tmp" "$real" || exit 1
    tmp=""
  ) || {
    echo "ERROR: the new content could not be written to ${real}; the values file is as it was." >&2
    return 1
  }
}

# write_tfvars_string <resolved-path> <var-name> <value> [abort-hint]
# Replace-or-append a terraform string assignment, show a key-masked diff,
# confirm, install. Duplicates collapse, because terraform takes the last
# assignment and a stale duplicate below the rewritten line would win over the
# value the operator was shown.
#
# The abort hint is the caller's, because what a declined write leaves behind
# differs by caller and a generic line would be wrong somewhere: a minted
# webhook key is already installed on a host and needs regenerating, while an
# ARN read back from IAM is still there to be read again. Omitted, the refusal
# says only that the file is unchanged, which is always true.
write_tfvars_string() {
  local path="$1" var="$2" value="$3" hint="${4:-}" tmp
  umask 077
  tmp="$(mktemp "${TMPDIR:-/tmp}/footbag-tfvars.XXXXXX")"

  VAR_NAME="$var" VAR_VALUE="$value" awk '
    BEGIN { pattern = "^[ \t]*" ENVIRON["VAR_NAME"] "[ \t]*="; seen = 0 }
    $0 ~ pattern {
      if (!seen) { printf "%s = \"%s\"\n", ENVIRON["VAR_NAME"], ENVIRON["VAR_VALUE"]; seen = 1 }
      next
    }
    { print }
    END { if (!seen) printf "%s = \"%s\"\n", ENVIRON["VAR_NAME"], ENVIRON["VAR_VALUE"] }
  ' "$path" > "$tmp"

  echo ""
  echo "Terraform values change in ${path} (key masked):"
  diff -u <(tfvars_mask "$path") <(tfvars_mask "$tmp") || true
  echo ""

  if ! confirm_from_tty "Type APPLY to write this to ${path}: " "APPLY"; then
    rm -f "$tmp"
    echo ""
    echo "Aborted: the values file is unchanged." >&2
    [[ -n "$hint" ]] && printf '%s\n' "$hint" >&2
    return 1
  fi

  if ! tfvars_replace "$path" < "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  rm -f "$tmp"
  echo "    wrote ${var} to ${path}"
  return 0
}

# Set to "yes" by a caller's --yes flag, matching the deploy wrapper's -y.
#
# Assigned unconditionally, NOT defaulted from the environment. Defaulting it
# as "${ASSUME_YES:-no}" would let every script sourcing this file inherit the
# variable from whatever shell launched it: an exported ASSUME_YES=yes would
# accept the typed confirmation on a production apply, on arming live payments,
# and on restoring a database, with no terminal involved and nothing printed to
# say so. The name is generic enough that an unrelated tool could set it.
#
# Having each caller clear the variable before sourcing is a convention every
# new script has to remember and one no test can enforce from the outside.
# Assigning here removes the class instead: a caller cannot inherit what the
# library always overwrites, and --yes still works because every caller parses
# its flags after this file is sourced.
ASSUME_YES="no"

# require_target <value> <accepted...> — which environment a run lands on.
#
# A hand-written case in each script drifts in wording and in accepted set,
# and the sets genuinely differ: the apply wrapper takes a third `shared`
# target, and the production-only levers take one. Nor could anything check
# that a new script had the guard at all. This is the same move as the
# confirmation flag above, for the same reason -- a safety property that depends
# on every script independently getting the same thing right belongs where
# every script already goes.
#
# The accepted values are the caller's, so a script whose subject exists in one
# environment expresses that by naming one. What is shared is the refusal, its
# wording, and the fact that there is never a default. Every operator script
# names the environment with --target, so that is the flag the refusal names.
require_target() {
  local value="$1"
  shift
  local accepted=("$@") candidate
  local flag="--target"

  if [[ "${#accepted[@]}" -eq 0 ]]; then
    echo "ERROR: require_target was called with no accepted values." >&2
    return 2
  fi

  # The accepted set, written the way nineteen scripts already wrote it:
  # "'a'", "'a' or 'b'", "'a', 'b' or 'c'". Matching the established phrasing
  # rather than inventing a house style is deliberate. Eighteen test files
  # assert on these words, and those assertions are pinning a contract with the
  # operator that has no reason to change just because the implementation moved.
  # A refactor that rewrites every error message is a refactor nobody can review
  # for behaviour, because every diff line looks like a change.
  local list=""
  local i
  for (( i = 0; i < ${#accepted[@]}; i++ )); do
    if (( i == 0 )); then
      list="'${accepted[i]}'"
    elif (( i == ${#accepted[@]} - 1 )); then
      list="${list} or '${accepted[i]}'"
    else
      list="${list}, '${accepted[i]}'"
    fi
  done

  if [[ -z "$value" ]]; then
    echo "ERROR: ${flag} is required (${list})." >&2
    echo "       There is deliberately no default. Which environment a run" >&2
    echo "       lands on is never inherited from ambient state: a forgotten" >&2
    echo "       flag would otherwise send the run somewhere unintended, and" >&2
    echo "       every step after it would succeed just as readily." >&2
    return 2
  fi

  for candidate in "${accepted[@]}"; do
    [[ "$value" == "$candidate" ]] && return 0
  done

  echo "ERROR: ${flag} must be ${list} (got '${value}')." >&2
  return 2
}

# confirm_from_tty <prompt> <expected-word>
# Reads from the terminal rather than stdin, because stdin is the credential
# pipe and a prompt reading from it would swallow the next line of the
# operator's credential file. Returns non-zero unless the operator types the
# expected word exactly, or --yes was given.
#
# The tty is probed by opening it, not with `[ -r /dev/tty ]`. That test checks
# the device node's permissions, which pass in a process with no controlling
# terminal, while the open then fails with "No such device or address" -- so the
# permission test reports a terminal that is not there.
#
# Without a terminal and without --yes this refuses rather than defaulting. The
# prompt guards overwriting a deployed host's configuration, and a default of
# "go ahead" is not one to take on a caller's behalf.
#
# Opening /dev/tty is necessary but not sufficient, because a controlling
# terminal outlives the redirection of the standard streams. A script spawned by
# a test harness from an interactive shell has stdout and stderr on pipes while
# /dev/tty still reaches the developer's terminal, so probing the device alone
# would print a prompt into their session and block the suite on an answer only a
# human could give. Requiring stdout and stderr to be terminals as well makes the
# refusal deterministic wherever output is captured. stdin is deliberately not
# checked: under the credential-pipe pattern it belongs to the piped secret, which
# is the whole reason this reads from /dev/tty instead.
#
# The refusal names no flag, and that is deliberate. Sixteen callers accept
# --yes and seven do not, and several of the seven refuse it correctly: they
# mint a credential, delete an access key, or replace a live database, and a
# non-interactive bypass is the thing that must not exist on those. A refusal
# offering a way out that the caller's own parser rejects costs the reader a
# second failed run before they work out that an interactive shell is the only
# answer. The alternative, a variable each caller sets to declare that it does
# accept the flag, is rejected on principle: a safety or accuracy property that
# depends on every script independently remembering something belongs where
# every script already goes, not in a convention no test can enforce from
# outside. A caller that does take
# --yes documents it in its own usage text, which is where a reader looks for a
# flag.
confirm_from_tty() {
  local prompt="$1" expected="$2" answer=""
  if [[ "$ASSUME_YES" == "yes" ]]; then
    echo "${prompt}[--yes]" >&2
    return 0
  fi
  if ! terminal_present; then
    echo "" >&2
    echo "ERROR: no terminal to confirm on." >&2
    echo "       Re-run this from an interactive shell. If this script accepts a" >&2
    echo "       flag to confirm without asking, its --help says so." >&2
    return 1
  fi
  tty_discard_pending
  printf '%s' "$prompt" > /dev/tty
  read -r answer < /dev/tty || answer=""
  [[ "$answer" == "$expected" ]]
}
