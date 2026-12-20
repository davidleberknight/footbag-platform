#!/usr/bin/env bash
# prove-production-credential.sh
#
# Proves, in one sitting with one typed password, that the production host sudo
# password reaches the read-only production scripts the way it is meant to:
# typed once at the terminal here, then handed down a pipe to every child that
# reaches the host, none of which asks for it again. It changes nothing.
#
# WHY THIS EXISTS.
#
# Production's password is never filed. Each script that reaches the host asks
# for it at the terminal, at most once per run, or takes it from a calling run
# that hands it on. Every script's own suite proves its half of that with stand-ins;
# this proves the whole path against the real host, in one run, rather than
# leaving it as a list of commands in a runbook.
#
# WHAT IT DOES.
#
#   1. Asks for the production host sudo password once, at the terminal.
#   2. Runs each child below from this checkout, one at a time, with its output
#      captured and with no controlling terminal (setsid): a child that tried
#      to ask anything at the terminal fails visibly instead of waiting on it.
#      A child that reaches the host is handed the password down a pipe, with
#      the handoff marker; a child that reaches no host is given nothing.
#   3. Proves for each child: it exited 0; it never asked at the terminal (no
#      prompt or no-terminal refusal in its output); and, for one that reaches
#      the host, that it said "credential: handed on by the calling run".
#   4. Lists every child as proved or failed in the closing report, with the
#      children's own errors and warnings.
#
# THE CHILDREN, each in a mode that reads and changes nothing.
#
#   Reach the host, handed the password:
#     verify-host-env.sh --target production
#     host-diagnostics.sh --target production status   (docker compose ps)
#     verify-origin-fence.sh --target production
#     test-smoke.sh --target production
#   Reach no host, given no password; run to prove they still ask nothing:
#     arming.sh --target production --status --profile footbag-operator
#     production-live-marker.sh --status --profile footbag-operator
#     ses-sender-cutover.sh --target production --dry-run
#     restore-host.sh --target production --status
#
# No child of the list was dropped: each mode above reads and changes nothing.
# The last four read only the values file and the account, so they show that
# no password is asked for where none is needed, not the handoff itself.
#
# WHAT IT REFUSES.
#
#   - Any argument. The subject is production's password, which exists in one
#     environment only, so there is no --target.
#   - To run without a terminal, or on an empty password (the shared
#     acquisition's refusals).
#   - To take the password from a calling run: a handoff marker it was started
#     with is dropped, so the password it hands on is always one typed here.
#   - To run without setsid, which is what takes the terminal away from each
#     child; without it a child that asked would hold the run rather than fail.
#
# Usage:
#   bash scripts/prove-production-credential.sh
#
# Test seam (CI only; operators never set it), announced on stderr when set:
# PROVE_PRODUCTION_CREDENTIAL_SCRIPTS_DIR replaces the directory the children
# are run from.
#
# Exit: 0 every child proved; 1 a child failed, or a refusal after looking at
# the workstation; 2 usage error, refused before any work.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

usage() {
  # Bounded by the first `set -eu` rather than a line number, so editing the
  # header cannot silently truncate the help text.
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

case "${1:-}" in
  "") ;;
  -h|--help) usage 0 ;;
  *) echo "ERROR: unknown argument '$1'; this script takes none (try --help)" >&2; exit 2 ;;
esac

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/operator-credential.sh
source "${SCRIPT_DIR}/lib/operator-credential.sh"
# Run by a person, never by another run: the password it hands on is the one
# typed here, so a handoff marker it was started with is dropped.
operator_password_handoff_refuse

CHILD_DIR="${PROVE_PRODUCTION_CREDENTIAL_SCRIPTS_DIR:-$SCRIPT_DIR}"
if [[ -n "${PROVE_PRODUCTION_CREDENTIAL_SCRIPTS_DIR:-}" ]]; then
  echo "NOTE: running the children from a stand-in directory (PROVE_PRODUCTION_CREDENTIAL_SCRIPTS_DIR); this run proves nothing about the real scripts or the host." >&2
fi

# One row per child: whether it reaches the host, then the script and its
# arguments. The order is the order they run in.
CHILDREN=(
  "host|verify-host-env.sh --target production"
  "host|host-diagnostics.sh --target production status"
  "host|verify-origin-fence.sh --target production"
  "host|test-smoke.sh --target production"
  "none|arming.sh --target production --status --profile footbag-operator"
  "none|production-live-marker.sh --status --profile footbag-operator"
  "none|ses-sender-cutover.sh --target production --dry-run"
  "none|restore-host.sh --target production --status"
)

HANDED_NOTE="credential: handed on by the calling run"
# What a child prints when it asks at the terminal or is refused one: the
# production password prompt, the shared acquisition's refusal, and the typed
# confirmation's refusal.
ASKED_RE='Host sudo password for footbag-production:|typed at the terminal, and this|no terminal to confirm on'

command -v setsid >/dev/null 2>&1 \
  || cr_die "setsid is not installed (util-linux). It is what takes the terminal away from each child, so a child that asked would hold the run instead of failing. Nothing was run."

for row in "${CHILDREN[@]}"; do
  read -r -a words <<<"${row#*|}"
  [[ -r "${CHILD_DIR}/${words[0]}" ]] || cr_die "missing child script: ${CHILD_DIR}/${words[0]}. Nothing was run."
done

operator_password_acquire footbag-production \
  || cr_die "no production host sudo password (the reason is printed above). Nothing was run."

WORK="$(mktemp -d)"
cr_cleanup rm -rf -- "$WORK"

n=0
for row in "${CHILDREN[@]}"; do
  n=$((n + 1))
  reach="${row%%|*}"
  read -r -a words <<<"${row#*|}"
  label="${row#*|}"
  out="${WORK}/${n}.out"
  err="${WORK}/${n}.err"
  echo "== ${label}"
  rc=0
  # The marker is a prefix on this one call, never exported; the password goes
  # down a pipe, never into an argument list. FOOTBAG_CR_REPORT_TO, which the
  # report library exported, lists each child's problems in this run's report.
  if [[ "$reach" == "host" ]]; then
    printf '%s\n' "$SUDO_PASS" \
      | FOOTBAG_HOST_PASSWORD_HANDOFF=1 setsid --wait bash "${CHILD_DIR}/${words[0]}" "${words[@]:1}" \
        >"$out" 2>"$err" || rc=$?
  else
    setsid --wait bash "${CHILD_DIR}/${words[0]}" "${words[@]:1}" </dev/null >"$out" 2>"$err" || rc=$?
  fi

  why=()
  (( rc == 0 )) || why+=("exit ${rc}")
  if grep -qE -e "$ASKED_RE" -- "$out" "$err"; then
    why+=("it asked at the terminal")
  fi
  if [[ "$reach" == "host" ]] && ! grep -qF -e "$HANDED_NOTE" -- "$err"; then
    why+=("it did not say it took the handed-on password")
  fi
  if (( ${#why[@]} == 0 )); then
    if [[ "$reach" == "host" ]]; then
      cr_proved "${label}: exit 0, took the handed-on password, asked nothing at the terminal"
    else
      cr_proved "${label}: exit 0, reached no host and asked nothing at the terminal"
    fi
    echo "   proved"
  else
    # The reason, on screen beside the verdict, from both streams: a test
    # runner reports its failures on stdout. The lines naming a failure first,
    # then the last lines of each stream; the full output is not kept once
    # the run ends.
    {
      grep -hE -e 'FAIL|ERROR|Error:|×|✗|AssertionError' -- "$out" "$err" | head -n 20 \
        || [[ $? -eq 1 ]]
      tail -n 15 -- "$out"
      tail -n 5 -- "$err"
    } | sed 's/^/   | /' >&2
    cr_error "${label}: $(IFS=';'; echo "${why[*]}" | sed 's/;/; /g')"
  fi
done

SUDO_PASS=""
cr_finish
