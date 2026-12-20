#!/usr/bin/env bash
# rehearse-code-rollback.sh
#
# Rolls staging's code back to an earlier commit and forward again, as one run,
# and proves the host ran each.
#
# WHY THIS EXISTS.
#
# A bad release is recovered by deploying the commit before it. That is the one
# production recovery with no rehearsal of its own: every other drill deploys
# forward, so the first time anyone ships an older commit onto a newer host
# would be during an outage. This takes both halves on staging, where a step
# that does not work costs nothing.
#
# WHAT IT DOES, in order:
#
#   1. Reads the commit staging runs, from the host's own deploy record.
#   2. Chooses the nearest earlier commit on that commit's first-parent line
#      that a code-only deploy can put there: one with the same database
#      migrations, the same schema and the same pinned host tools.
#   3. Shows both commits and asks for APPLY.
#   4. Checks the earlier commit out in a throwaway worktree, deploys it with
#      that commit's own deploy_to_aws.sh -k, and proves the host records it.
#   5. Does the same for the commit it started from, and proves the host is back
#      on it. This runs even when the rollback failed, because a failed deploy
#      leaves the host in a state only another deploy settles.
#
# The database and the media are never touched. The worktrees hold no values
# file, so a deploy from one skips the check that staging's Terraform matches
# the tree and says so: an older commit's Terraform is not meant to match.
#
# WHAT IT REFUSES.
#
#   - Any target but staging.
#   - A host whose record is missing, unreadable, or of a deploy that carried
#     uncommitted files: no commit describes what it runs, so nothing could put
#     it back.
#   - A commit this checkout does not hold.
#   - A run where none of the ten commits before it qualifies.
#   - A host with under half its CPU burst capacity, or whose reading fails.
#   - A run with no terminal, or any word but APPLY.
#
# If the return fails or the run is interrupted before it, staging is left on
# whichever commit the last deploy reached, and the run ends red naming the
# command that puts it right.
#
# Usage:
#   bash scripts/rehearse-code-rollback.sh --target staging
#
# Flags:
#   --target staging   required; never defaulted.
#
# Test seams (CI only; operators never set these), each announced on stderr:
# REHEARSE_ROLLBACK_REPO replaces the repository whose commits are deployed,
# REHEARSE_ROLLBACK_TF_BIN replaces terraform, REHEARSE_ROLLBACK_HEALTH_BIN
# replaces the CPU check, and FOOTBAG_HOST_SSH_BIN replaces
# the ssh client.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# confirm_from_tty, require_host_ssh_opts, terminal_present, require_target.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

TARGET=""

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${REPO_ROOT}/scripts/${BASH_SOURCE[0]##*/}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    -h|--help) usage 0 ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done

if [[ "$TARGET" == "production" ]]; then
  cr_die "a rollback is rehearsed on staging only: what production runs is never replaced to practise"
fi
require_target "$TARGET" staging || exit 2

REPO="${REHEARSE_ROLLBACK_REPO:-$REPO_ROOT}"
TF_BIN="${REHEARSE_ROLLBACK_TF_BIN:-terraform}"
for seam in REHEARSE_ROLLBACK_REPO REHEARSE_ROLLBACK_TF_BIN REHEARSE_ROLLBACK_HEALTH_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done

# What a code-only deploy cannot move backwards: the database's migrations and
# schema, which it leaves on the host as they are, and the host tools' pins,
# which it requires the host to meet.
HELD_PATHS=(database/migrations database/schema.sql ops/tool-versions.env)
CANDIDATES=10

terminal_present \
  || cr_die "no terminal: this replaces the release staging runs, and asks for APPLY first. Run it from an interactive shell."

ALIAS="footbag-${TARGET}"
require_ssh_alias "$ALIAS" || exit 1
require_host_ssh_opts || exit 1

# ── What staging runs ────────────────────────────────────────────────────────

# host_record: the host's deploy record, world-readable by design, so reading it
# needs no password.
host_record() {
  "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" -o BatchMode=yes "$ALIAS" "cat /srv/footbag/deployed-from" </dev/null
}
# record_field <name> <record>: one field's value, empty when absent.
record_field() {
  sed -nE "s/^(.* )?$1=([^ ]+).*$/\2/p" <<<"$2" | head -n 1
}
# full_commit <name>: the full commit id the repository holds under that name.
full_commit() {
  git -C "$REPO" rev-parse --verify --quiet "$1^{commit}"
}

RECORD="$(host_record)" || cr_die "could not read what ${ALIAS} was deployed from; nothing was changed"
RECORDED="$(record_field commit "$RECORD")"
DIRTY="$(record_field dirty "$RECORD")"
[[ "$RECORDED" =~ ^[0-9a-f]{7,40}$ ]] \
  || cr_die "${ALIAS}'s deploy record names no commit ('${RECORDED}'); deploy a commit first: bash deploy_to_aws.sh --target ${TARGET}"
[[ "$DIRTY" == "0" ]] \
  || cr_die "${ALIAS} was deployed with ${DIRTY:-an unknown number of} uncommitted file(s), so no commit could put it back. Deploy a committed tree first: bash deploy_to_aws.sh --target ${TARGET}"
ORIGINAL="$(full_commit "$RECORDED")" \
  || cr_die "${ALIAS} runs commit ${RECORDED}, which this checkout does not hold. Fetch it, then run this again."

# ── Where to roll back to ────────────────────────────────────────────────────

EARLIER=""
while IFS= read -r commit; do
  if git -C "$REPO" diff --quiet "$commit" "$ORIGINAL" -- "${HELD_PATHS[@]}"; then
    EARLIER="$commit"
    break
  elif [[ $? != 1 ]]; then
    cr_die "git could not compare ${commit} with ${ORIGINAL}; nothing was changed"
  fi
done < <(git -C "$REPO" rev-list --first-parent --skip=1 --max-count="$CANDIDATES" "$ORIGINAL")
[[ -n "$EARLIER" ]] \
  || cr_die "none of the ${CANDIDATES} commits before ${RECORDED} has the same migrations, schema and host tools, so a code-only deploy cannot roll back to any of them"

# Two deploys, each restarting the site, so the host needs CPU allowance for
# both: run short of it, the site does not start and neither release is left up.
HEALTH_BIN="${REHEARSE_ROLLBACK_HEALTH_BIN:-${SCRIPT_DIR}/check-env-health.sh}"
bash "$HEALTH_BIN" --target "$TARGET" --burst-only --min-burst 50 </dev/null \
  || cr_die "${ALIAS} was not shown to have the CPU allowance two deploys need; nothing was deployed. Let it recover and run this again."

describe() { git -C "$REPO" log -1 --format='%h %s' "$1"; }

echo ""
echo "About to replace the release ${ALIAS} runs, twice:"
echo "  roll back to  $(describe "$EARLIER")"
echo "  then return to $(describe "$ORIGINAL")"
echo "  Code only: the database and the media are left alone. Each deploy restarts"
echo "  the staging site for a short while."
echo ""
confirm_from_tty "Type 'APPLY' to rehearse the rollback: " "APPLY" \
  || cr_die "not confirmed; nothing was deployed"

# ── The two deploys ──────────────────────────────────────────────────────────

aws_profile_ensure || cr_die "the AWS identity for this run could not be settled; nothing was deployed"

WORK="$(mktemp -d)"
WORKTREES=()
remove_worktrees() {
  local wt
  for wt in "${WORKTREES[@]+"${WORKTREES[@]}"}"; do
    [[ -e "$wt" ]] && git -C "$REPO" worktree remove --force "$wt"
  done
  rm -rf -- "$WORK"
}
cr_cleanup remove_worktrees

STARTED=0
RETURNED=0
# Registered after the worktrees' removal, so it runs before it: what the
# operator has to do comes first.
say_recovery() {
  (( STARTED && ! RETURNED )) || return 0
  cr_error "staging may not be running ${RECORDED}. Put it right from a checkout of ${RECORDED}: bash deploy_to_aws.sh --target ${TARGET} -k"
}
cr_cleanup say_recovery

# deploy_commit <commit> <name>: that commit, deployed by its own deploy script
# and proved from the host's record. The deploy runs directly, not under the
# report's log, because it may ask a question at the terminal.
deploy_commit() {
  local commit="$1" name="$2" tree="${WORK}/$2" record deployed
  git -C "$REPO" worktree add --quiet --detach "$tree" "$commit" || { cr_error "the ${name} worktree could not be made"; return 1; }
  WORKTREES+=("$tree")
  # The deploy ends by reading Terraform's outputs, which a new worktree cannot
  # do until it is initialized.
  cr_run "terraform init for the ${name}" -- "$TF_BIN" -chdir="${tree}/terraform/${TARGET}" init -input=false || return 1
  STARTED=1
  bash "${tree}/deploy_to_aws.sh" --target "$TARGET" -k || { cr_error "the ${name} deploy failed"; return 1; }
  record="$(host_record)" || { cr_error "could not read what ${ALIAS} runs after the ${name}"; return 1; }
  deployed="$(full_commit "$(record_field commit "$record")")" || deployed=""
  if [[ "$deployed" != "$commit" || "$(record_field dirty "$record")" != "0" ]]; then
    cr_error "after the ${name}, ${ALIAS} records '${record//$'\n'/ }', not a clean ${commit}"
    return 1
  fi
  cr_proved "${ALIAS} ran $(describe "$commit") after the ${name}"
}

echo "== Rolling back to $(describe "$EARLIER")"
deploy_commit "$EARLIER" rollback || true

if (( ! STARTED )); then
  cr_unproved "the rollback: nothing was deployed"
  cr_finish
fi

echo "== Returning to $(describe "$ORIGINAL")"
if deploy_commit "$ORIGINAL" return; then
  RETURNED=1
fi
cr_unproved "that the site's pages work on either release: the deploys check that the site is up"
cr_finish
