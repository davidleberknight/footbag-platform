#!/usr/bin/env bash
# rehearse-live-recovery.sh
#
# Rehearses, on staging, the three database recoveries a live production can
# need, through the scripts production would run them with, and proves what
# each left behind.
#
# WHY THIS EXISTS.
#
# Once production is live a restore runs under guards that nothing below it
# meets: the snapshot must hold the newest audit row of the database it
# replaces, and that database must be proved off the host and kept under
# quarantine/ for thirty days before anything replaces it, by its final backup
# or, when the backup refuses it, by uploading it as it stands. Those guards
# change at go-live, and a recovery path nobody has run is a belief. This runs
# each one on staging, where a step that does not work costs nothing, with
# scripts/restore-db.sh --rehearse-live arming exactly what a live production
# restore arms.
#
# WHAT IT DOES, in order. Each recovery is scripts/restore-db.sh itself, which
# asks for its own APPLY, so the operator types APPLY three times.
#
#   1. Proves the host is in a state to start from: a database in place, no
#      erasure replay pending, and a backup that takes the database now.
#   2. Ordinary recovery. Stops the service, so no audit row lands between the
#      backup and the restore, takes a backup and proves it, and restores it
#      over the database in place, then proves: the stack is ready, the backup
#      timer runs, the database it replaced is kept under quarantine/ (read
#      back and matched by its newest job run), and the next backup takes the
#      restored database.
#   3. A host rebuilt from a disk snapshot. Stops the service and the backup
#      timer, takes a final backup and proves it in the bucket, then puts a
#      routine snapshot at least an hour older in place, undeclared, proves
#      the backup refuses it, and starts the timer again, as a rebuilt host
#      boots with it. Restores the newest snapshot over it, then proves: the
#      stack is ready, the backup timer runs, the stale database itself is
#      kept under quarantine/ (matched by its newest job run), and the next
#      backup takes the restored database.
#   4. A freshly built host. Stops the service and the backup timer, takes a
#      final backup and proves it, and sets the database aside so none is in
#      place. Restores that backup with --onto-empty and starts the backup
#      timer, as bootstrap's install step does, then proves: the stack is
#      ready, the backup timer runs, nothing was kept under quarantine/, and
#      the next backup takes the restored database.
#
# Every database set aside on the host is named the way a restore names its
# own copy, so the seven-day pruning every restore runs removes it.
#
# WHAT IT REFUSES.
#
#   - Any target but staging: production's live database is never replaced to
#     practise.
#   - A run with no terminal, since each restore asks for APPLY.
#   - A host that is not staging by its own record, has no database in place,
#     has an erasure replay pending, or whose backup does not take its
#     database: the rehearsal starts from a host that recovers nothing yet.
#
# If a recovery fails or the run stops part way, the host is left as the last
# step left it and the closing report names the restore that puts it right;
# once it is right, run this again from the start.
#
# Usage (the sudo password is read from stdin, line 1; which file holds it
# follows the account the alias connects as, and the run names it):
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/rehearse-live-recovery.sh --target staging
#
# Exit status: 0 when every recovery is proved, 1 when one is not or the run
# was refused after looking at its environment (no terminal, no credential,
# or the host), 2 for a refused argument (missing, unknown or malformed).
#
# Test seam (CI only; operators never set it), announced on stderr:
# REHEARSE_RESTORE_DB replaces scripts/restore-db.sh. The host is reached
# through FOOTBAG_HOST_SSH_BIN, which the shared host library reads and
# announces.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"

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
if [[ "$TARGET" != "staging" ]]; then
  cr_error "the live-recovery rehearsal runs on staging only, named with --target staging (got '${TARGET}'): production's live database is never replaced to practise"
  exit 2
fi

RESTORE_DB="${REHEARSE_RESTORE_DB:-${SCRIPT_DIR}/restore-db.sh}"
[[ -n "${REHEARSE_RESTORE_DB:-}" ]] \
  && echo "SYNTHETIC: REHEARSE_RESTORE_DB='${REHEARSE_RESTORE_DB}' -- this run proves nothing about the estate." >&2
REMOTE_HALF="${SCRIPT_DIR}/internal/rehearse-live-recovery-remote.sh"
REPORT_LIB="${SCRIPT_DIR}/lib/closing-report-remote.sh"
LOCK_LIB="${SCRIPT_DIR}/lib/host-db-lock-remote.sh"
READINESS_LIB="${SCRIPT_DIR}/lib/stack-readiness-remote.sh"
for f in "$RESTORE_DB" "$REMOTE_HALF" "$REPORT_LIB" "$LOCK_LIB" "$READINESS_LIB"; do
  [[ -r "$f" ]] || cr_die "missing ${f}"
done

ASSUME_YES=no
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"

terminal_present \
  || cr_die "no terminal: each restore this runs asks for APPLY. Run it from an interactive shell."

ALIAS="footbag-${TARGET}"
require_operator_stdin "scripts/rehearse-live-recovery.sh --target ${TARGET}" "$ALIAS" "$TARGET" \
  || cr_die "no operator credential on standard input"
require_ssh_alias "$ALIAS" || cr_die "no usable ssh alias ${ALIAS}"
require_host_ssh_opts || cr_die "no ssh options for ${ALIAS}"
require_host_is "$ALIAS" "$TARGET" || cr_die "the host behind ${ALIAS} did not confirm it is ${TARGET}"

FIX="put the newest backup back with: < <credential> bash scripts/restore-db.sh --target staging --rehearse-live (adding --onto-empty when no database is in place)"
cr_cleanup say_fix_on_failure
say_fix_on_failure() {
  (( ${#CR_ERRORS[@]} )) || [[ "$(cr_exit_status)" != 0 ]] || return 0
  echo "" >&2
  echo "The rehearsal did not finish. If staging is not serving its database, ${FIX}; then run this again." >&2
}

# host <MODE> [KEY=VALUE...]: one session of the host half; its stdout goes to
# HOST_OUT, its problems to this run's report.
HOST_OUT="$(mktemp)"
cr_cleanup rm -f "$HOST_OUT"
send_half() {
  local kv
  {
    printf '%s\n' "$SUDO_PASS"
    printf 'EXPECTED_ENV=%q\n' "$TARGET"
    for kv in "$@"; do printf '%s=%q\n' "${kv%%=*}" "${kv#*=}"; done
    cat "$REPORT_LIB" "$LOCK_LIB" "$READINESS_LIB" "$REMOTE_HALF"
  } | "$HOST_SSH_BIN" "${HOST_SSH_OPTS[@]}" "$ALIAS" 'sudo -k -S -p "" bash'
}
host() {
  local mode="$1"; shift
  local rc=0
  cr_run_marked "rehearsal ${mode} on ${ALIAS}" -- send_half "MODE=${mode}" "$@" > "$HOST_OUT" || rc=$?
  grep -v '^REHEARSE_' "$HOST_OUT" || [[ $? == 1 ]]
  return "$rc"
}
# answer <KEY>: the value the last session printed for it.
answer() { sed -n "s/^REHEARSE_$1=//p" "$HOST_OUT" | tail -n 1; }

# restore <args...>: scripts/restore-db.sh as a live production recovery runs
# it, on staging. It asks for its own APPLY on the terminal.
restore() {
  printf '%s\n' "$SUDO_PASS" | bash "$RESTORE_DB" --target "$TARGET" --rehearse-live "$@"
}

# known_kept: what is under quarantine/ before a recovery, so the verify after
# it judges only what the recovery itself kept.
KNOWN=""
known_kept() {
  host probe || return 1
  KNOWN="$(answer QUARANTINE)"
}

# verify <label> <expect-kept>: what a recovery left, then a backup. Sets KEPT
# to the copy the recovery kept, if any.
KEPT=""
verify() {
  local label="$1" kept="$2"
  host verify "KNOWN=${KNOWN}" "EXPECT_KEPT=${kept}" \
    || { cr_error "${label}: the host is not in the state the recovery should leave"; return 1; }
  KEPT="$(answer KEPT)"
  host backup-now EXPECT=taken \
    || { cr_error "${label}: the backup does not take the restored database"; return 1; }
  return 0
}

# ── 1. A host to start from ──────────────────────────────────────────────────
echo "== 1. Is ${ALIAS} in a state to recover from?"
host probe || cr_die "could not read the state of ${ALIAS}"
[[ "$(answer DB_PRESENT)" == "yes" ]] \
  || cr_die "no database is in place on ${ALIAS}; ${FIX}"
[[ "$(answer REPLAY_PENDING)" == "no" ]] \
  || cr_die "an erasure replay is pending on ${ALIAS}; finish it with scripts/restore-db.sh --target staging --resume-erasure-replay, then run this again"
host backup-now EXPECT=taken \
  || cr_die "the backup on ${ALIAS} does not take its database, so no recovery can be judged from here; ${FIX}"
START_KEY="$(answer BACKUP_KEY)"
cr_proved "${ALIAS} served a database its backup took (${START_KEY})"

failed=0

# ── 2. Ordinary recovery ─────────────────────────────────────────────────────
echo ""
echo "== 2. Ordinary recovery: restore a backup over the database in place"
if host stage-quiet; then
  final_key="$(answer FINAL_KEY)"
  replaced_run="$(answer REPLACED_JOB_RUN)"
  known_kept || cr_die "could not list what ${ALIAS} keeps under quarantine/"
  if restore --snapshot "$final_key" && verify "ordinary recovery" "jobrun:${replaced_run}"; then
    cr_proved "ordinary recovery: ${final_key} restored, the replaced database kept under quarantine/ (${KEPT}), backups resumed"
  else
    cr_error "ordinary recovery was not proved"
    failed=1
  fi
else
  cr_error "the ordinary-recovery state could not be staged"
  failed=1
fi

# ── 3. A host rebuilt from a disk snapshot ───────────────────────────────────
if (( ! failed )); then
  echo ""
  echo "== 3. A host rebuilt from a disk snapshot: an older database in place, undeclared"
  if host stage-stale; then
    final_key="$(answer FINAL_KEY)"
    stale_run="$(answer STALE_JOB_RUN)"
    echo "    restoring ${final_key} over $(answer STALE_KEY)"
    known_kept || cr_die "could not list what ${ALIAS} keeps under quarantine/"
    if restore --snapshot "$final_key" && verify "rebuilt-host recovery" "jobrun:${stale_run}"; then
      cr_proved "rebuilt-host recovery: the backup refused the stale database, the restore kept it whole under quarantine/ (${KEPT}) and put ${final_key} back, backups resumed"
    else
      cr_error "rebuilt-host recovery was not proved"
      failed=1
    fi
  else
    cr_error "the rebuilt-host state could not be staged"
    failed=1
  fi
fi

# ── 4. A freshly built host ──────────────────────────────────────────────────
if (( ! failed )); then
  echo ""
  echo "== 4. A freshly built host: no database in place"
  if host stage-empty; then
    final_key="$(answer FINAL_KEY)"
    known_kept || cr_die "could not list what ${ALIAS} keeps under quarantine/"
    if restore --onto-empty --snapshot "$final_key" && host timer-on && verify "fresh-host recovery" none; then
      cr_proved "fresh-host recovery: ${final_key} restored onto a host with no database, nothing to keep, backups resumed"
    else
      cr_error "fresh-host recovery was not proved"
      failed=1
    fi
  else
    cr_error "the fresh-host state could not be staged"
    failed=1
  fi
fi

(( failed )) && cr_unproved "the recoveries after the first that failed were not run"
cr_unproved "the host rebuild and bootstrap scripts around these restores: their script tests pin the flags they pass"
cr_finish
