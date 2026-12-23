#!/usr/bin/env bash
# host-diagnostics.sh
#
# Runs the host diagnostics on a deployed host and brings the output back, over
# the same pinned connection every other privileged step in this tree uses.
#
# WHY THIS EXISTS.
#
# The deploy ships only the scripts the host itself invokes, so any copy of the
# diagnostics on a host is as old as whoever last put it there, and a hand-typed
# ssh carries none of the host-key pinning the scripts pass on their own command
# line. This script sends the diagnostics from this checkout on every run, over a
# pinned connection, so the answer comes from the current script and from the
# host that was meant.
#
# One ssh session carries one stream into `sudo -k -S -p '' bash -s`: the sudo
# password as line one, then the subcommand and its arguments as a `set --`
# line, then scripts/lib/closing-report-remote.sh and
# scripts/lib/log-redaction-remote.sh, then
# scripts/internal/host-diagnostics-remote.sh. Nothing is written to the host, so there is no
# copy to go stale and nothing to remove afterwards.
#
# Every problem the diagnostics meet on the host is a marked line, listed in this
# script's closing report; a run nested in another script on that library is
# listed in the caller's report instead. The exit is the diagnostic's own: 0 with
# no error, 3 when a check answers "not proved" (closed as NOT PROVED, not as a
# failure), and otherwise non-zero with the reason in the report.
#
# WHAT IT REFUSES TO DO.
#
#   - Connect without the pinned host-key file. Same refusal as the deploy, for
#     the same reason: the sudo password goes out as line one of the stream.
#   - Take staging's sudo password from anywhere but the operator credential
#     file that every other script on this path reads.
#   - Take production's from a file at all. It is asked for once at the
#     terminal, or handed on by a calling run that already asked for it.
#
# Usage:
#   bash scripts/host-diagnostics.sh --target staging
#   bash scripts/host-diagnostics.sh --target staging status
#   bash scripts/host-diagnostics.sh --target production host-access
#
# The subcommand and any arguments after it are passed through to the
# diagnostics script unchanged; with none, it runs that script's own default.
#
# Flags:
#   --target <staging|production>  which host to run against. No default: which
#                                  host a diagnostic describes is never inherited
#                                  from ambient state.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/ssh-known-hosts.sh
source "${SCRIPT_DIR}/lib/ssh-known-hosts.sh"
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

DIAGNOSTICS="${SCRIPT_DIR}/internal/host-diagnostics-remote.sh"
TARGET=""

usage() {
  cat <<'EOF'
Usage: bash scripts/host-diagnostics.sh --target <staging|production> [subcommand [args...]]

Streams the diagnostics script to the host over the pinned connection, runs it
there as root and brings the output back. Nothing is written to the host.

  --target <env>   staging or production. Required; never defaulted.

Anything after the flags is passed to the diagnostics script unchanged.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="${2:-}"
      shift 2 || { echo "ERROR: --target requires an argument" >&2; exit 2; }
      ;;
    --help|-h) usage; exit 0 ;;
    --*)
      echo "ERROR: unknown flag '$1'" >&2
      usage >&2
      exit 2
      ;;
    *) break ;;
  esac
done

# After the flags, so --help prints usage alone.
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
REDACT_LIB="${SCRIPT_DIR}/lib/log-redaction-remote.sh"

# The shared refusal rather than another copy of it, so an operator meets the
# same words here as in every other script that names an environment.
require_target "$TARGET" staging production || exit 2

ALIAS="footbag-${TARGET}"

[[ -r "$DIAGNOSTICS" ]] || cr_die "cannot read ${DIAGNOSTICS}"
[[ -r "$REPORT_LIB" ]] || cr_die "cannot read ${REPORT_LIB}"
[[ -r "$REDACT_LIB" ]] || cr_die "cannot read ${REDACT_LIB}"

# The shared rule rather than another copy of it. The diagnostics use sudo on the
# host, so they need the sudo password of whatever account the alias connects as,
# and building the path here from the environment alone is how a run reads the
# shared account's password while connecting as a named person. Production's is
# never filed: the shared acquisition asks for it at the terminal, or takes it
# from a calling run that hands it on, so a diagnostic nested in another run
# asks nothing a second time.
SUDO_PASS=""
if [[ "$TARGET" == production ]]; then
  operator_password_acquire "$ALIAS" || exit 1
else
  require_operator_credential "$ALIAS" "$TARGET" || exit 1
  CRED_FILE="$OPERATOR_CREDENTIAL_FILE"
fi

require_pinned_known_hosts || exit 1
SSH_OPTS=("${FOOTBAG_SSH_PIN_OPTS[@]}" -o "ConnectTimeout=10")

# Read once, from line one, exactly as every other script on this path does. Never
# from a flag, never from the environment, and never echoed. A file whose only
# line has no trailing newline still holds the password: read returns non-zero
# at the end of the file but keeps what it read, and the empty check below is
# what catches a file with nothing on its first line.
if [[ "$TARGET" != production ]]; then
  IFS= read -r SUDO_PASS < "$CRED_FILE" || [[ -n "$SUDO_PASS" ]] || SUDO_PASS=""
  if [[ -z "$SUDO_PASS" ]]; then
    cr_die "the first line of ${CRED_FILE} is empty; expected the host sudo password."
  fi
fi
require_host_is "$ALIAS" "$TARGET" || exit 1

# Nothing is uploaded: the body is streamed into one root shell, which is the
# wire pattern every privileged step in this tree uses. There is no file on the
# host, so there is no staging path to choose, no copy for two operators to
# collide over, and no cleanup for a crash or an interrupt to skip.
#
# The whole script runs AS ROOT, under one `sudo -k -S -p ""`, rather than each of
# its own `sudo` calls being answered separately: those calls would need a
# terminal, which a one-shot ssh does not allocate. Run as root, each one is a
# no-op that succeeds, and the password crosses once as line one of the stream
# rather than being cached on the host for a later command to inherit. `-k`
# ignores any cached timestamp so the host consumes precisely the line supplied.
#
# The subcommand and its arguments travel on the stream as a `set --` line,
# never on the host's command line: an argument is often a member's email or id,
# and a command line is readable by every process on the host. printf is a
# builtin, so the values reach no process's argv here either.
DIAG_ARGS=""
if (( $# > 0 )); then
  DIAG_ARGS="$(printf ' %q' "$@")"
fi

# The reporting functions go ahead of the body, so the diagnostics find them
# already defined and mark every problem they meet for this report. The client
# is the one require_host_is used, so the run reaches the host it checked.
send_session() {
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'set --%s\n' "$DIAG_ARGS"
    cat "$REPORT_LIB" "$REDACT_LIB" "$DIAGNOSTICS"
  } | "$HOST_SSH_BIN" "${SSH_OPTS[@]}" "$ALIAS" "sudo -k -S -p '' bash -s"
}

# Marked, never cr_run: a privileged session's output is not kept on disk. Exit 3
# is a check's "not proved", an answer and not a failure.
DIAG_STATUS=0
cr_run_marked --answers 3 "diagnostics on ${ALIAS}" -- send_session || DIAG_STATUS=$?

case "$DIAG_STATUS" in
  0)
    cr_proved "the diagnostics ran to the end on ${ALIAS}"
    cr_finish
    ;;
  3)
    cr_unproved "a check on ${ALIAS} answered not proved; its lines above say which"
    cr_finish_with 3 "NOT PROVED"
    ;;
  *)
    # Already listed by cr_run_marked; the exit stays the diagnostic's own, so
    # a caller can still tell an unreachable host (ssh's 255) from a failed check.
    cr_finish_with "$DIAG_STATUS" FAILED
    ;;
esac
