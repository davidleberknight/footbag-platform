#!/usr/bin/env bash
# migration-case-matrix.sh
#
# Proves the migrating deploy on a real host before anything depends on it: that
# it refuses what it should, applies what it should, and puts the database back
# byte for byte when a migration fails.
#
# WHY THIS EXISTS. After go-live a migration is the one deploy that can destroy
# rows no rebuild can recreate. Its tests run against stand-ins; only a real
# host shows that the stop, the copy, the restore and the off-host snapshot
# work together. Each case goes through scripts/deploy-migrate.sh as an operator
# would run it, with throwaway migration files that touch only tables they made
# themselves, and is judged by what that run reported happened, never by its
# exit status alone.
#
# STAGING runs every case, unattended:
#
#   1. Refusals that cost nothing, made before the host is reached: no migration
#      named; a missing, an unreadable and an empty file; one managing its own
#      transaction; an illegal name; no target and an unknown one.
#   2. An additive migration applies, and the preserved rows do not change.
#   3. The same file again is skipped.
#   4. The same file with other bytes is refused.
#   5. A migration whose second statement fails is put back, byte for byte.
#   6. One that leaves an orphan row is put back the same way.
#   7. One that writes rows applies, and its own smoke checks prove the site
#      serves after all of the above.
#
# Staging is left holding the throwaway tables, so rebuild it afterwards.
#
# PRODUCTION, BEFORE LAUNCH ONLY, runs the short form, each change behind the
# typed APPLY of the script that makes it, three in all:
#
#   1. A failing migration is put back, byte for byte.
#   2. An additive one applies: one ledger row, the member, payment, media and
#      audit rows unchanged, the archive unchanged, and the database from before
#      it pinned off the host.
#   3. That pinned snapshot is restored, which removes the throwaway table, and
#      the same rows are read unchanged.
#
# A run stopped between 2 and 3 leaves the throwaway table behind, and says how
# to remove it; a run that finds one left behind refuses the same way.
#
# WHAT IT REFUSES.
#
#   - A target it was not given. There is no default.
#   - Production, unless its live marker reads exactly false.
#   - Production holding an earlier run's throwaway migration.
#
# Usage. Staging's host sudo password is read from stdin, line 1; production's
# is never filed, so the run asks for it once at the terminal and hands it on to
# each script it runs:
#
#   < ~/AWS/AWS_OPERATOR.txt bash scripts/migration-case-matrix.sh --target staging
#   bash scripts/migration-case-matrix.sh --target production
#
# Test seams (CI only), each announced on stderr: MIGRATION_MATRIX_SCRIPTS is
# the directory the scripts it runs are found in, and MIGRATION_MATRIX_AWS_BIN
# replaces the AWS CLI.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# require_target, require_operator_stdin.
# shellcheck source=lib/host-env-remote.sh
source "${SCRIPT_DIR}/lib/host-env-remote.sh"
# shellcheck source=lib/aws-profile.sh
source "${SCRIPT_DIR}/lib/aws-profile.sh"

usage() {
  sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  cr_finish
}

TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 || { cr_error "--target requires an argument"; exit 2; } ;;
    -h|--help) usage ;;
    *) cr_error "unknown argument '$1' (try --help)"; exit 2 ;;
  esac
done
require_target "$TARGET" staging production || { cr_error "no environment to run against"; exit 2; }

SCRIPTS="${MIGRATION_MATRIX_SCRIPTS:-$SCRIPT_DIR}"
AWS_BIN="${MIGRATION_MATRIX_AWS_BIN:-aws}"
for seam in MIGRATION_MATRIX_SCRIPTS MIGRATION_MATRIX_AWS_BIN; do
  [[ -n "${!seam:-}" ]] && echo "SYNTHETIC: ${seam}='${!seam}' -- this run proves nothing about the estate." >&2
done

SUDO_PASS=""
require_operator_stdin "scripts/migration-case-matrix.sh --target ${TARGET}" "footbag-${TARGET}" "$TARGET" \
  || cr_die "no host sudo password was given (the reason is printed above)"
exec 0</dev/null

if [[ "$TARGET" == production ]]; then
  aws_profile_ensure || cr_die "no AWS identity could be settled; nothing was run"
fi

WORK="$(mktemp -d)"
cr_cleanup rm -rf -- "$WORK"
STAMP="$(date -u +%Y%m%d%H%M%S)"
PROBE="matrix_probe_${STAMP}"
# One-off names, never NNNN_: a numbered file applied on staging would be
# published as a rehearsal of a migration that does not exist.
file_for() { printf '%s/matrix_%s_%s.sql' "$WORK" "$STAMP" "$1"; }

say() { echo ""; echo "== $*"; }

# ── Running a child ──────────────────────────────────────────────────────────
# Each child reports into a private file rather than into this run: a case
# expects failures, which are its result and not this run's errors.
REPORT="${WORK}/report"
: > "$REPORT"
RC=0
# with_password <script> <args...>: the password on the child's stdin. Never
# through cr_run, which keeps a command's whole output on disk. On production
# the call carries the handoff marker, so the child takes the password this run
# was given rather than asking at the terminal again.
with_password() {
  : > "$REPORT"
  RC=0
  if [[ "$TARGET" == production ]]; then
    FOOTBAG_CR_REPORT_TO="$REPORT" FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "${SCRIPTS}/$1" "${@:2}" \
      < <(printf '%s\n' "$SUDO_PASS") || RC=$?
  else
    printf '%s\n' "$SUDO_PASS" | FOOTBAG_CR_REPORT_TO="$REPORT" bash "${SCRIPTS}/$1" "${@:2}" || RC=$?
  fi
}
reported_fact() { grep -qxF -- $'FACT\t'"$1" "$REPORT"; }
reported_error() { grep -qE -- $'^ERROR\t.*'"$1" "$REPORT"; }

migrate() {
  local -a yes=()
  [[ "$TARGET" == staging ]] && yes=(--yes)
  with_password deploy-migrate.sh --target "$TARGET" "${yes[@]+"${yes[@]}"}" --migration "$1"
}

# expect_applied <case>, expect_put_back <case> <error ERE>: judge the run just
# made, or stop, since the database is then in a state no later case expects.
expect_applied() {
  (( RC == 0 )) && reported_fact migration-applied \
    || cr_die "$1: the migration was not applied (exit ${RC}); the deploy's own lines above say why"
  cr_proved "$1: applied"
}
expect_put_back() {
  (( RC != 0 )) || cr_die "$1: the migration should have failed, and the deploy reported success"
  reported_error "$2" || cr_die "$1: the deploy failed, but not with the failure this case makes; its own lines above say why"
  reported_fact migration-restored \
    || cr_die "$1: the database was not proved byte-identical to the copy taken before the migration"
  cr_proved "$1: the database put back byte for byte"
}

# read_rows <file>: the preserved rows' digests, and the one-off migrations the
# ledger names, as the host reads them.
# Staging's diagnostics read their own credential file; production's are handed
# the password this run was given.
read_rows() {
  if [[ "$TARGET" == production ]]; then
    FOOTBAG_CR_REPORT_TO="$REPORT" FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "${SCRIPTS}/host-diagnostics.sh" \
        --target "$TARGET" table-digests --records-before "$RECORDS_BEFORE" \
        < <(printf '%s\n' "$SUDO_PASS") > "${WORK}/rows.out" \
      || cr_die "the preserved rows on ${TARGET} could not be read"
  else
    FOOTBAG_CR_REPORT_TO="$REPORT" bash "${SCRIPTS}/host-diagnostics.sh" --target "$TARGET" \
        table-digests --records-before "$RECORDS_BEFORE" </dev/null > "${WORK}/rows.out" \
      || cr_die "the preserved rows on ${TARGET} could not be read"
  fi
  grep -E '^DIGEST ' "${WORK}/rows.out" > "$1" || cr_die "${TARGET} reported no digest of the preserved rows"
  grep -E '^LEDGER matrix_' "${WORK}/rows.out" > "${1}.ledger" || [[ $? == 1 ]]
}
# expect_rows_kept <before> <after> <case>
expect_rows_kept() {
  cmp -s -- "$1" "$2" || cr_die "$3: the preserved rows changed: $(diff -- "$1" "$2" | grep -E '^>' | tr '\n' ' ' || [[ $? == 1 ]])"
  cr_proved "$3: the preserved rows are unchanged ($(wc -l < "$1" | tr -d ' ') groups)"
}

write_failing() {
  local f; f="$(file_for failing)"
  printf 'CREATE TABLE %s_failing (id INTEGER PRIMARY KEY);\nALTER TABLE no_such_table_%s ADD COLUMN one TEXT;\n' "$PROBE" "$STAMP" > "$f"
  printf '%s' "$f"
}
write_additive() {
  local f; f="$(file_for additive)"
  printf 'CREATE TABLE %s (id INTEGER PRIMARY KEY, note TEXT);\n' "$PROBE" > "$f"
  printf '%s' "$f"
}

# Audit rows written after this moment are the running site's own, not judged.
# Set back ten minutes, because this machine's clock and the host's may differ
# and a row landing between two reads would look like one that changed.
RECORDS_BEFORE="$(date -u -d '-10 minutes' +%Y-%m-%dT%H:%M:%SZ)"

# ── Staging: every case ──────────────────────────────────────────────────────
# refused <case> <error ERE> <deploy-migrate args...>: the run must refuse with
# that message before it reaches the host. It is given no password, so a run
# that fails to refuse cannot reach the host either.
refused() {
  local name="$1" said="$2"
  shift 2
  : > "$REPORT"
  RC=0
  FOOTBAG_CR_REPORT_TO="$REPORT" bash "${SCRIPTS}/deploy-migrate.sh" "$@" </dev/null >/dev/null || RC=$?
  (( RC != 0 )) || cr_die "${name}: the run was not refused"
  reported_error "$said" || cr_die "${name}: refused, but not for this reason; its own lines above say why"
  ! reported_fact host-half-started || cr_die "${name}: refused only after the host was reached"
  cr_proved "${name}: refused before the host was reached"
}

if [[ "$TARGET" == staging ]]; then
  say "The refusals that cost nothing"
  good="$(write_additive)"
  empty="$(file_for empty)"; : > "$empty"
  locked="$(file_for locked)"; cp -- "$good" "$locked"; chmod 000 "$locked"
  own="$(file_for own)"; printf 'BEGIN;\nCREATE TABLE %s_own (id INTEGER);\nCOMMIT;\n' "$PROBE" > "$own"
  spaced="${WORK}/matrix ${STAMP}.sql"; cp -- "$good" "$spaced"
  refused "no migration named" '--migration is required' --target staging --yes
  refused "a missing file" 'cannot read migration file' --target staging --yes --migration "${WORK}/no-such-file.sql"
  refused "an unreadable file" 'cannot read migration file' --target staging --yes --migration "$locked"
  refused "an empty file" 'is empty' --target staging --yes --migration "$empty"
  refused "a file managing its own transaction" 'must not manage its own transaction' --target staging --yes --migration "$own"
  refused "an illegal name" 'must contain only letters' --target staging --yes --migration "$spaced"
  refused "no target" 'name the host with --target' --yes --migration "$good"
  refused "an unknown target" 'name the host with --target' --target elsewhere --yes --migration "$good"

  say "An additive migration"
  read_rows "${WORK}/rows.before"
  migrate "$good"
  expect_applied "an additive migration"
  read_rows "${WORK}/rows.after"
  expect_rows_kept "${WORK}/rows.before" "${WORK}/rows.after" "an additive migration"

  say "The same file again"
  migrate "$good"
  (( RC == 0 )) && reported_fact migration-skipped \
    || cr_die "the same file again: it was not skipped (exit ${RC}); the deploy's own lines above say why"
  cr_proved "the same file again: skipped"

  say "The same file, edited"
  printf -- '-- edited since it was applied\n' >> "$good"
  migrate "$good"
  (( RC != 0 )) && reported_error 'was already applied to this database, but the file has' \
    || cr_die "the same file, edited: it was not refused for its changed bytes (exit ${RC})"
  cr_proved "the same file, edited: refused"

  say "A migration whose second statement fails"
  migrate "$(write_failing)"
  expect_put_back "a failing second statement" 'the migration SQL failed'

  say "A migration that leaves an orphan row"
  orphan="$(file_for orphan)"
  {
    printf 'CREATE TABLE %s_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES %s(id));\n' "$PROBE" "$PROBE"
    printf -- '-- DATA CHANGE: one row in the table this file just created; the check that follows puts it back.\n'
    printf 'INSERT INTO %s_child (id, parent_id) VALUES (1, 999);\n' "$PROBE"
  } > "$orphan"
  migrate "$orphan"
  expect_put_back "an orphan row" 'foreign-key violations'

  say "A migration that writes rows"
  rows="$(file_for rows)"
  {
    printf -- '-- DATA CHANGE: one row in a throwaway table only these cases use; nothing reads it.\n'
    printf "INSERT INTO %s (id, note) VALUES (1, 'written');\n" "$PROBE"
  } > "$rows"
  migrate "$rows"
  expect_applied "a migration that writes rows"
  reported_fact release-live || cr_die "the site was not proved serving after the cases"
  cr_proved "the site serves after every case (the last deploy's own checks)"
  read_rows "${WORK}/rows.after"
  expect_rows_kept "${WORK}/rows.before" "${WORK}/rows.after" "every case"
  cr_unproved "the throwaway tables removed from staging: rebuild it"
  cr_finish
fi

# ── Production: the short form ───────────────────────────────────────────────
# The marker is read here as well as on the host, so a live production costs no
# deploy and no typed word.
marker="$(FOOTBAG_CR_REPORT_TO="$REPORT" bash "${SCRIPTS}/production-live-marker.sh" --status --profile footbag-operator </dev/null)" \
  || cr_die "the production-live marker could not be read; nothing was run"
grep -qE 'currently reads: false$' <<<"$marker" \
  || cr_die "production is live, or its marker does not read false. These cases run on production only before launch; nothing was run"

PINNED_KEY=""
# The throwaway table is on production from the additive case until the pinned
# snapshot is restored, so a run that ends in between says how to remove it.
how_to_clear() {
  echo "To remove it, restore the database from just before it, then run this again:" >&2
  echo "  bash scripts/restore-db.sh \\" >&2
  echo "      --target production --snapshot \\" >&2
  echo "      $1" >&2
}
LEFT_ON=0
say_if_left_on() {
  (( LEFT_ON )) || return 0
  cr_error "production may still hold the throwaway migration matrix_${STAMP}_additive.sql; running this again says whether it does"
  how_to_clear "${PINNED_KEY:-<the key under pre-migration/matrix_${STAMP}_additive/>}"
}
cr_cleanup say_if_left_on

say "Production as it is now"
read_rows "${WORK}/rows.before"
if [[ -s "${WORK}/rows.before.ledger" ]]; then
  left="$(head -n 1 "${WORK}/rows.before.ledger")"; left="${left#LEDGER }"
  key="$("$AWS_BIN" s3api list-objects-v2 --region us-east-1 --bucket footbag-production-db-snapshots \
      --prefix "pre-migration/${left%.sql}/" --query 'Contents[].Key' --output text 2>"${WORK}/aws.err")" \
    || cr_die "an earlier run left ${left} on production, and its pinned snapshot could not be listed: $(tail -n 1 "${WORK}/aws.err")"
  key="$(tr '\t' '\n' <<<"$key" | sort | tail -n 1)"
  [[ "$key" == pre-migration/* ]] \
    || cr_die "an earlier run left ${left} on production, and no pinned snapshot of it is in the snapshots bucket; nothing was run"
  how_to_clear "$key"
  cr_die "an earlier run left ${left} on production; nothing was run"
fi
# archive_now <file>: every archive object and its content tag.
archive_now() {
  "$AWS_BIN" s3api list-objects-v2 --region us-east-1 --bucket footbag-production-archive \
      --query 'Contents[].[Key,ETag]' --output text 2>"${WORK}/aws.err" | sort > "$1" \
    || cr_die "the archive could not be listed: $(tail -n 1 "${WORK}/aws.err")"
  [[ -s "$1" && "$(head -n 1 "$1")" != None ]] || cr_die "the archive lists no objects, so nothing could show it is kept"
}
archive_now "${WORK}/archive.before"

say "A migration that fails"
migrate "$(write_failing)"
expect_put_back "a failing migration" 'the migration SQL failed'

say "An additive migration"
good="$(write_additive)"
LEFT_ON=1
migrate "$good"
if (( RC != 0 )) && ! reported_fact host-half-started; then LEFT_ON=0; fi
PINNED_KEY="$(sed -nE 's#^PROVED\t.*pinned off the host at s3://[^/]+/(pre-migration/[^,]+\.db\.gz),.*#\1#p' "$REPORT" | tail -n 1)"
expect_applied "an additive migration"
[[ -n "$PINNED_KEY" ]] || cr_die "an additive migration: the deploy named no pinned snapshot to go back to"
cr_proved "an additive migration: the database from before it is pinned at ${PINNED_KEY}"
read_rows "${WORK}/rows.after"
expect_rows_kept "${WORK}/rows.before" "${WORK}/rows.after" "an additive migration"
[[ "$(cat "${WORK}/rows.after.ledger")" == "LEDGER $(basename "$good")" ]] \
  || cr_die "an additive migration: the ledger does not hold exactly its one row"
cr_proved "an additive migration: one ledger row"
archive_now "${WORK}/archive.after"
cmp -s -- "${WORK}/archive.before" "${WORK}/archive.after" || cr_die "an additive migration: the archive's objects changed"
cr_proved "an additive migration: the archive's $(wc -l < "${WORK}/archive.after" | tr -d ' ') objects are unchanged"

say "The pinned snapshot restored"
with_password restore-db.sh --target production --snapshot "$PINNED_KEY"
(( RC == 0 )) || cr_die "the pinned snapshot was not restored (exit ${RC}); its own lines above say why"
read_rows "${WORK}/rows.restored"
[[ ! -s "${WORK}/rows.restored.ledger" ]] || cr_die "the throwaway migration is still in the ledger after the restore"
LEFT_ON=0
cr_proved "the pinned snapshot restored: the throwaway migration is gone"
expect_rows_kept "${WORK}/rows.before" "${WORK}/rows.restored" "the pinned snapshot restored"
cr_finish
