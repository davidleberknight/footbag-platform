#!/usr/bin/env bash
# check_migrations_additive.sh
#
# A migration file is additive. It does not drop, it does not rename, and it
# does not quietly rewrite the rows that are already there.
#
# Reason: the migrating deploy promotes the new code and images BEFORE it runs
# the migration, and restoring the pre-migration database on failure does not
# put the old code back. The host therefore comes up running the new release
# against the old schema, and the only thing that makes that state serviceable
# rather than broken is expand-and-contract: add a column in one release, read
# it in the next, remove it in a third once nothing reads it. An additive
# migration is also the only shape that survives a restore to a snapshot taken
# before it ran, which is the recovery path the whole backup story rests on.
#
# Two kinds of statement are refused, and each declares itself with its own
# marker, because they are different admissions:
#
#   -- CONTRACTION: <why nothing reads this any more>
#       A schema removal, which is the third release of expand-and-contract.
#       Covers a drop, a rename, a column drop written with or without the
#       optional COLUMN keyword, and a direct edit of the schema table, which
#       removes a table's definition while containing neither word.
#
#   -- DATA CHANGE: <what it writes, and why a restore still serves>
#       A statement that writes or removes rows. The deploy path names an
#       additive backfill against live data as an intended use, so this is not
#       forbidden; it is the one shape of migration whose damage a schema read
#       cannot show afterwards, so it says what it is doing. Inserting and
#       deleting rows are in this class too: nothing about either is visible in
#       the schema, and no later release puts deleted rows back.
#
# The file is read by statement, as SQLite reads it, through the splitter in
# scripts/lib/sql_statements.py, not line by line: a statement's keywords may
# span lines, and a keyword in a comment or a string is not a statement. A
# trigger definition is not a data change, though its body writes rows,
# because creating it writes none.
#
# The marker is read per statement, not per file: it sits among the statement's
# own comments, above it or after its semicolon on the same line, which is where
# the explanation belongs. A file-scoped marker meant one acknowledged
# contraction bought immunity for every statement under it, including ones
# written later by someone reading the header as already settled.
#
# Comments are exempt from the match, so a header explaining what a migration
# deliberately does not do cannot trip its own gate.
#
# Resolves its own root through git, so a test can stand up a throwaway
# repository and run this inside it rather than writing a fixture into the real
# tree. Delegated from scripts/ci/assert_conventions.sh.
#
# With --file <path> it checks that one file instead, wherever it lives: the
# migrating deploy runs it on the file it is about to ship, so a one-off
# migration outside database/migrations meets the same gate as a committed one.
set -euo pipefail

# The splitter is found beside this script, not under the repository being
# checked, which in a test is a throwaway one holding only migrations.
LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../lib" && pwd)"

if [[ "${1:-}" == "--file" ]]; then
  [[ -n "${2:-}" && -f "$2" && $# -eq 2 ]] \
    || { echo "[migrations-additive] --file takes one readable migration file" >&2; exit 2; }
  MIGRATIONS_DIR="$2"
else
  ROOT="$(git rev-parse --show-toplevel)"
  MIGRATIONS_DIR="${ROOT}/database/migrations"
fi

if [ ! -e "$MIGRATIONS_DIR" ]; then
  echo "[migrations-additive] pass (no migrations directory)"
  exit 0
fi

python3 -I - "$MIGRATIONS_DIR" "$LIB_DIR" <<'PY'
import pathlib, sys

# The statement splitter the migrating deploy uses too, so the gate and the
# deploy read a migration the same way: by statement, with comments, strings
# and trigger bodies understood, rather than by line.
sys.path.insert(0, sys.argv[2])
import sql_statements

WHY = {
    'CONTRACTION': '-- CONTRACTION: <why nothing reads this any more>',
    'DATA CHANGE': '-- DATA CHANGE: <what it writes, and why a restore still serves>',
}

root = pathlib.Path(sys.argv[1])
findings = []

for path in ([root] if root.is_file() else sorted(root.rglob('*.sql'))):
    text = path.read_text(encoding='utf-8', errors='replace')
    statements, _ = sql_statements.split(text)
    # A marker counts only among the statement's own comments: those written
    # since the statement before it ended, or after its own semicolon on the
    # same line. So an acknowledgement covers the statement it was written for
    # and not the one somebody adds underneath it.
    for stmt in statements:
        kind = sql_statements.classify(stmt)
        if kind in WHY and kind not in sql_statements.declared(stmt):
            findings.append((f'{path}:{stmt.start_line}', ' '.join(stmt.text.split())[:100], kind))

if findings:
    for where, statement, kind in findings:
        print(f'{where}: {statement}  [needs {kind}]', file=sys.stderr)
    print('', file=sys.stderr)
    print('  FAIL: a migration must be additive.', file=sys.stderr)
    print('        The deploy promotes new code before the migration runs and does not roll the',
          file=sys.stderr)
    print('        code back if it fails, so the release must work against the previous schema,',
          file=sys.stderr)
    print('        and a restore to a snapshot taken before the migration must still serve.',
          file=sys.stderr)
    print('        A statement that means it says so, on its own line or just above it:',
          file=sys.stderr)
    for kind in ('CONTRACTION', 'DATA CHANGE'):
        print(f'          {WHY[kind]}', file=sys.stderr)
    sys.exit(1)
PY

if [[ -f "$MIGRATIONS_DIR" ]]; then
  echo "[migrations-additive] pass (${MIGRATIONS_DIR##*/})"
  exit 0
fi
migration_count=$(find "$MIGRATIONS_DIR" -name '*.sql' -type f | wc -l | tr -d ' ')
echo "[migrations-additive] pass (${migration_count} migration file(s))"
