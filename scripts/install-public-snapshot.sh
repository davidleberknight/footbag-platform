#!/usr/bin/env bash
# install-public-snapshot.sh
#
# Makes the public snapshot the local database, so the site runs on this
# computer with the real public content, test personas to sign in as, and no
# member's data. It needs no Python and no data build.
#
# WHAT IT DOES.
#
#   1. Checks the snapshot is undamaged and really is a public snapshot, that
#      this branch is not older than it, and that nothing is using the local
#      database.
#   2. Says exactly what it replaces and where the old file goes, and takes the
#      typed APPLY.
#   3. Prepares the new database in a separate file: applies this branch's
#      migrations that the snapshot has not had, checks the result matches
#      database/schema.sql, and adds the test personas.
#   4. Moves the old database aside to a dated backup beside it, then puts the
#      new one in its place. A failure before this step leaves the old database
#      as it was, and a failure in it puts the old one back. The stand-in
#      payment provider's test records, which belong to one database, move aside
#      and into place with it.
#
# WHAT IT REFUSES.
#
#   - A snapshot this branch is older than: update the branch first.
#   - A branch whose schema.sql its own migrations do not produce. It never
#     offers to wipe the database instead: write the missing migration, or fetch
#     a fresh snapshot.
#   - A local database some program has open, a running local site above all.
#   - A run nobody confirms at a terminal.
#
# WHAT IT DOES NOT DO. It downloads nothing: scripts/fetch-public-snapshot.sh
# does that. It never deletes a backup. The photos and videos themselves are not
# in the snapshot, so a curated photo shows as missing.
#
# Usage:
#   bash scripts/install-public-snapshot.sh
#   bash scripts/install-public-snapshot.sh --from <file>
#
# Flags:
#   --from <file>  Install this snapshot instead of the one the fetch saved.
#   -h, --help     This text.
#
# Test seams, each announced on stderr:
#   PUBLIC_SNAPSHOT_TARGET_DB     the database replaced, in place of
#                                 database/footbag.db
#   PUBLIC_SNAPSHOT_SCHEMA_ROOT   the folder whose database/schema.sql and
#                                 database/migrations/ stand for this branch's
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

FROM=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      [[ $# -ge 2 && -n "$2" ]] || { echo "ERROR: --from requires a file" >&2; exit 2; }
      FROM="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,/^set -eu/{/^set -eu/d;p;}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "ERROR: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done
case "${FOOTBAG_ENV:-development}" in
  development) ;;
  *) echo "ERROR: FOOTBAG_ENV is '${FOOTBAG_ENV}'; this installs a developer's own database only" >&2; exit 2 ;;
esac

# shellcheck source=lib/closing-report.sh
source "${SCRIPT_DIR}/lib/closing-report.sh"
# shellcheck source=lib/public-snapshot.sh
source "${SCRIPT_DIR}/lib/public-snapshot.sh"
# shellcheck source=lib/release-migrations.sh
source "${SCRIPT_DIR}/lib/release-migrations.sh"
# shellcheck source=lib/release-ledger-remote.sh
source "${SCRIPT_DIR}/lib/release-ledger-remote.sh"

for seam in PUBLIC_SNAPSHOT_TARGET_DB PUBLIC_SNAPSHOT_SCHEMA_ROOT; do
  [[ -z "${!seam:-}" ]] || echo "SYNTHETIC: ${seam}='${!seam}' -- this run does not install the local database." >&2
done
TARGET="${PUBLIC_SNAPSHOT_TARGET_DB:-${REPO_ROOT}/database/footbag.db}"
SCHEMA_ROOT="${PUBLIC_SNAPSHOT_SCHEMA_ROOT:-${REPO_ROOT}}"
SOURCE="${FROM:-$(public_snapshot_file)}"

for tool in sqlite3 node; do
  command -v "$tool" >/dev/null 2>&1 || cr_die "${tool} is not installed"
done
[[ -d "${REPO_ROOT}/node_modules/tsx" ]] || cr_die "this checkout's packages are not installed; run: npm ci"
[[ -f "$SOURCE" ]] || cr_die "there is no public snapshot at ${SOURCE}; fetch one with scripts/fetch-public-snapshot.sh"
[[ ! -L "$TARGET" ]] || cr_die "${TARGET} is a link; this replaces a real file only"
public_snapshot_check "$SOURCE" || cr_die "nothing was changed"

# ── Does this branch carry everything the snapshot has had? ──────────────────
migrations="$(release_migrations_list "$SCHEMA_ROOT")"
# With no history given, every migration this branch lacks is named: the
# snapshot is then ahead of the branch, whatever kind of migration it was.
ahead="$(release_ledger_ahead "$SOURCE" "$migrations" "")" || cr_die "the snapshot's migration record could not be read"
if [[ -n "$ahead" ]]; then
  cr_die "the snapshot is newer than this branch: it already has $(cut -d' ' -f2 <<<"$ahead" | paste -sd ' '), which this branch does not carry. Update the branch from main, then run this again. Nothing was changed."
fi
gaps="$(release_ledger_gaps "$SOURCE" "$migrations")" || cr_die "the snapshot's migration record could not be read"
changed="$(sed -n 's/^changed //p' <<<"$gaps" | paste -sd ' ')"
[[ -z "$changed" ]] || cr_die "this branch edits a migration the snapshot has already had: ${changed}. Restore that file and put the change in a new migration. Nothing was changed."
mapfile -t pending < <(sed -n 's/^missing //p' <<<"$gaps")

# ── Is anything using the local database? ────────────────────────────────────
# Any program holding the file or its side files open, the running site above
# all: it would go on writing to the file moved aside. A program another user
# runs is not seen.
refuse_if_in_use() {
  local file files=() pids
  for file in "$TARGET" "${TARGET}-journal" "${TARGET}-wal" "${TARGET}-shm"; do
    [[ ! -e "$file" ]] || files+=("$file")
  done
  (( ${#files[@]} )) || return 0
  # Both exit 1 when any one of the files is not open, having still printed who
  # holds the others, so that status is no answer by itself.
  if command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -t -- "${files[@]}" 2>/dev/null | sort -u | paste -sd ' ')" || [[ $? == 1 ]]
  elif command -v fuser >/dev/null 2>&1; then
    pids="$(fuser "${files[@]}" 2>/dev/null | tr -s ' ')" || [[ $? == 1 ]]
  else
    cr_die "neither lsof nor fuser is installed, so this cannot tell whether the local site is running. Nothing was changed."
  fi
  [[ -z "${pids// /}" ]] || cr_die "the local database is in use (process ${pids}). Stop the local site and anything else reading the database, then run this again. Nothing was changed."
}
refuse_if_in_use

# ── What is replaced, and the go-ahead ───────────────────────────────────────
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="${TARGET%.db}.before-public-snapshot-${stamp}.db"
# The stand-in payment provider keeps its records in this folder beside the
# database they belong to. The kept name is one git already ignores.
LEDGER="$(dirname "$TARGET")/stub-payment-provider"
LEDGER_KEPT="${BACKUP}.bak-stub-payment-provider"
[[ ! -e "$BACKUP" ]] || cr_die "${BACKUP} already exists; run this again in a second. Nothing was changed."
# An install killed between its moves leaves the old database's newest writes
# here and the database itself under its backup name; they belong together.
if [[ ! -e "$TARGET" ]]; then
  for suffix in -journal -wal -shm; do
    [[ -e "${TARGET}${suffix}" ]] || continue
    kept="$(find "$(dirname "$TARGET")" -maxdepth 1 -name "$(basename "${TARGET%.db}").before-public-snapshot-*.db" | sort | tail -n 1)"
    cr_die "${TARGET} is missing but its side file ${TARGET}${suffix} is there, as an interrupted install leaves them. They belong to ${kept:-a database that is no longer beside them}. Rename that database back to ${TARGET}, then run this again. Nothing was changed."
  done
fi

echo ""
echo "New database:  ${SOURCE}"
echo "               $(sqlite3 -readonly "$SOURCE" "SELECT 'public snapshot built ' || json_extract(value_json, '\$.built_at') FROM system_config WHERE config_key = 'public_snapshot';")"
if (( ${#pending[@]} )); then
  echo "Migrations:    ${#pending[@]} of this branch's to apply: ${pending[*]}"
else
  echo "Migrations:    none to apply"
fi
echo "Sign-in:       the test personas are added; there is no real account in it"
if [[ -e "$TARGET" ]]; then
  echo "Replaces:      ${TARGET}"
  echo "               $(stat -c '%s bytes, last changed %y' "$TARGET" | cut -d. -f1)"
  echo "Kept as:       ${BACKUP}"
  echo "               Everything in the old database, test accounts you made included,"
  echo "               stays in that file and is not in the new one."
  [[ ! -e "$LEDGER" ]] || echo "Its test payment records in ${LEDGER} are kept as ${LEDGER_KEPT}"
else
  echo "Replaces:      nothing; there is no database at ${TARGET}"
fi
echo ""
confirm_from_tty "Type 'APPLY' to install it: " "APPLY" || cr_die "not confirmed; nothing was changed"

# ── Prepare the new database in its own folder ───────────────────────────────
# Beside the target, so the last step is a rename, and in a folder of its own,
# because seeding the personas writes the stand-in payment records beside the
# database it is given.
mkdir -p -- "$(dirname "$TARGET")"
work="$(mktemp -d "$(dirname "$TARGET")/.public-snapshot.XXXXXX")"
cr_cleanup rm -rf -- "$work"
NEW="${work}/new.db"
cp -- "$SOURCE" "$NEW"
chmod 0600 "$NEW"

# Each migration and its record commit together, as the deploy applies them, so
# the record can never claim one that did not run.
apply_migration() {
  local name="$1" file="${SCHEMA_ROOT}/database/migrations/$1" sum
  sum="$(awk -v n="$name" '$1 == n { print $2; exit }' <<<"$migrations")"
  {
    printf '.bail on\nPRAGMA foreign_keys=OFF;\nBEGIN;\n'
    cat -- "$file"
    printf "\nINSERT INTO schema_migrations (filename, checksum, applied_at, applied_by) VALUES ('%s', '%s', strftime('%%Y-%%m-%%dT%%H:%%M:%%fZ','now'), 'install-public-snapshot.sh');\nCOMMIT;\n" "$name" "$sum"
  } | sqlite3 -safe "$NEW"
}
for name in ${pending[@]+"${pending[@]}"}; do
  echo "== applying migration ${name}"
  cr_run "migration ${name}" -- apply_migration "$name" || cr_die "migration ${name} failed; the local database is unchanged"
done

# The same comparison ./run_dev.sh makes when it starts, which offers to wipe
# the database on a difference; settled here, it has nothing to offer.
columns_of() {
  sqlite3 "$1" "SELECT m.name || '|' || p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p
    WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' ORDER BY 1;"
}
sqlite3 "${work}/schema.db" < "${SCHEMA_ROOT}/database/schema.sql" || cr_die "database/schema.sql could not be read; the local database is unchanged"
columns_of "${work}/schema.db" > "${work}/schema.columns"
columns_of "$NEW" > "${work}/new.columns"
differs="$(diff "${work}/schema.columns" "${work}/new.columns" | sed -n 's/^\([<>]\) \(.*\)|\(.*\)/\1 \2.\3/p' || [[ $? == 1 ]])"
if [[ -n "$differs" ]]; then
  sed -e 's/^</  only in schema.sql: /' -e 's/^>/  only in the snapshot:/' <<<"$differs" >&2
  cr_die "the snapshot with this branch's migrations does not match database/schema.sql, in the columns above. If this branch adds them, give it the migration that does; otherwise update the branch or fetch a fresh snapshot. The local database is unchanged."
fi
broken="$(sqlite3 "$NEW" "PRAGMA integrity_check; PRAGMA foreign_key_check;")"
[[ "$broken" == "ok" ]] || cr_die "the prepared database is not sound: $(head -n 1 <<<"$broken"). The local database is unchanged."

# Mail a developer's site captures shows within seconds rather than half a minute.
sqlite3 "$NEW" "INSERT INTO system_config (id, created_at, config_key, value_json, effective_start_at, reason_text, changed_by_member_id)
  VALUES ('cfg_dev_outbox_poll', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'outbox_poll_interval_seconds', '2', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'Local dev fast outbox poll so the captured-email viewer updates promptly', NULL);"

echo "== adding the test personas"
seed_personas() { FOOTBAG_ENV=development FOOTBAG_DB_PATH="$NEW" bash "${SCRIPT_DIR}/manage-test-personas.sh" --seed-test-personas; }
cr_run "persona seed" -- seed_personas || cr_die "the test personas could not be added; the local database is unchanged"
sqlite3 "$NEW" "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;" >/dev/null
[[ ! -s "${NEW}-wal" ]] || cr_die "the prepared database could not be closed cleanly; the local database is unchanged"

# ── Swap ─────────────────────────────────────────────────────────────────────
# Checked again: preparing took a while, and the site may have been started.
refuse_if_in_use

# The side files hold the old database's newest writes, or what undoes an
# unfinished one, so they move with it, under the names SQLite looks for beside the backup. Left behind, they
# would be read into the new database and damage it.
put_old_back() {
  [[ "$(cr_exit_status)" != 0 && ! -e "$TARGET" ]] || return 0
  local suffix
  if [[ -e "$LEDGER_KEPT" ]]; then
    rm -rf -- "$LEDGER"
    mv -- "$LEDGER_KEPT" "$LEDGER"
  fi
  for suffix in -journal -wal -shm ""; do
    [[ ! -e "${BACKUP}${suffix}" ]] || mv -- "${BACKUP}${suffix}" "${TARGET}${suffix}"
  done
}
cr_cleanup put_old_back
for suffix in "" -journal -wal -shm; do
  [[ ! -e "${TARGET}${suffix}" ]] || mv -- "${TARGET}${suffix}" "${BACKUP}${suffix}"
done
[[ ! -e "$LEDGER" ]] || mv -- "$LEDGER" "$LEDGER_KEPT"
[[ ! -e "${work}/stub-payment-provider" ]] || mv -- "${work}/stub-payment-provider" "$LEDGER"
mv -- "$NEW" "$TARGET"

counts="$(sqlite3 -readonly "$TARGET" "SELECT (SELECT COUNT(*) FROM events) || ' events, ' || (SELECT COUNT(*) FROM clubs) || ' clubs, '
  || (SELECT COUNT(*) FROM members WHERE is_system = 0) || ' test personas' WHERE EXISTS (SELECT 1 FROM system_config WHERE config_key = 'public_snapshot');")" || cr_die "the installed database could not be read back; the old one, if there was one, is ${BACKUP}"
[[ -n "$counts" ]] || cr_die "the installed database does not read back as the public snapshot; the old one is ${BACKUP}"
echo ""
echo "Installed: ${counts}."
[[ ! -e "$BACKUP" ]] || echo "The old database is ${BACKUP}; delete it when you no longer need it."
echo "Start the site with ./run_dev.sh, or with npm run dev:all, which needs no Python."
cr_proved "${TARGET} is the public snapshot with every migration of this branch and the test personas"
cr_unproved "the pages themselves: open the site to see them"
cr_finish
