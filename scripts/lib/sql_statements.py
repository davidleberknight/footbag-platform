"""Split a migration file into statements and classify each one.

The additive-migration gate and the migrating deploy both have to answer the
same question about a migration: what does each statement do? A line-oriented
grep answers a different one. It misses a keyword that does not begin a line or
that spans two (`DELETE` then `FROM` on the next), it reads a keyword inside a
block comment or a string as a statement, it cannot see SQLite's optional
COLUMN keyword (`ALTER TABLE t DROP c`), and it cannot tell a trigger body's
`BEGIN` and `END` from a transaction the file opens itself. This module splits
on statement boundaries the way SQLite does, keeping each statement's own
comments beside it, so a declaration marker covers the statement it was
written above and no other.

Used as a library by scripts/ci/check_migrations_additive.sh and as a command by
scripts/deploy-migrate.sh:

    python3 scripts/lib/sql_statements.py deploy-check < migration.sql

which exits non-zero, naming each line, when the file manages its own
transaction or carries a line the sqlite3 shell would run as a dot-command.
"""

import re
import sys

WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


class Statement:
    """One statement: its SQL with comments removed, the comments written in it
    or just above it, the line it starts on, and any dot-command lines met
    before it."""

    def __init__(self):
        self.code = []
        self.comments = []
        self.start_line = None

    @property
    def text(self):
        return "".join(self.code).strip()

    def words(self):
        return [w.upper() for w in WORD.findall(self.text)]


def split(sql):
    """Return (statements, dot_command_lines).

    A statement ends at a semicolon outside any string, identifier quote or
    comment, except inside a trigger body, which runs from its BEGIN to the
    matching END (CASE ... END inside the body is counted so its END is not
    taken for the body's). A dot-command line is one the sqlite3 shell would
    read as a command: a line whose first non-blank character is a dot while no
    statement is pending.
    """
    statements = []
    dot_lines = []
    current = Statement()
    i = 0
    n = len(sql)
    line = 1
    at_line_start = True
    # Trigger tracking for the current statement.
    in_body = False
    case_depth = 0
    body_ended = False
    last_end_line = None

    def pending():
        return current.text != ""

    while i < n:
        ch = sql[i]

        if at_line_start:
            j = i
            while j < n and sql[j] in " \t":
                j += 1
            if j < n and sql[j] == "." and not pending():
                end = sql.find("\n", j)
                end = n if end == -1 else end
                dot_lines.append((line, sql[j:end].rstrip()))
                i = end
                continue
            at_line_start = False

        if ch == "\n":
            line += 1
            at_line_start = True
            current.code.append(ch)
            i += 1
            continue

        if sql.startswith("--", i):
            end = sql.find("\n", i)
            end = n if end == -1 else end
            # A comment after a statement's semicolon, on the same line, is
            # that statement's own: it is where a one-line declaration sits.
            if statements and not pending() and last_end_line == line:
                statements[-1].comments.append(sql[i:end])
            else:
                current.comments.append(sql[i:end])
            i = end
            continue

        if sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            end = n if end == -1 else end + 2
            chunk = sql[i:end]
            current.comments.append(chunk)
            line += chunk.count("\n")
            current.code.append(" ")
            i = end
            continue

        if ch in "'\"`[":
            close = "]" if ch == "[" else ch
            j = i + 1
            while j < n:
                if sql[j] == close:
                    # A doubled quote is an escaped quote inside the literal.
                    if close != "]" and j + 1 < n and sql[j + 1] == close:
                        j += 2
                        continue
                    break
                j += 1
            chunk = sql[i:j + 1]
            if current.start_line is None:
                current.start_line = line
            line += chunk.count("\n")
            current.code.append(chunk)
            i = j + 1
            continue

        m = WORD.match(sql, i) if (ch.isalpha() or ch == "_") else None
        if m:
            word = m.group(0).upper()
            if current.start_line is None:
                current.start_line = line
            words_so_far = current.words()
            is_trigger = (
                len(words_so_far) >= 1
                and words_so_far[0] == "CREATE"
                and "TRIGGER" in words_so_far[1:4]
            )
            if is_trigger and not body_ended:
                if not in_body and word == "BEGIN":
                    in_body = True
                elif in_body and word == "CASE":
                    case_depth += 1
                elif in_body and word == "END":
                    if case_depth > 0:
                        case_depth -= 1
                    else:
                        in_body = False
                        body_ended = True
            current.code.append(m.group(0))
            i = m.end()
            continue

        if ch == ";" and not in_body:
            if pending():
                statements.append(current)
                current = Statement()
                last_end_line = line
            # An empty statement keeps no comments of its own: they carry
            # forward to the statement they were written above.
            in_body = False
            case_depth = 0
            body_ended = False
            i += 1
            continue

        if not ch.isspace() and current.start_line is None:
            current.start_line = line
        current.code.append(ch)
        i += 1

    if pending():
        statements.append(current)
    return statements, dot_lines


TRANSACTION_WORDS = {"BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"}
WRITE_WORDS = {"INSERT", "REPLACE", "UPDATE", "DELETE"}
SCHEMA_TABLES = {"SQLITE_MASTER", "SQLITE_SCHEMA", "SQLITE_TEMP_MASTER", "SQLITE_TEMP_SCHEMA"}


def classify(stmt):
    """What a statement does, for the gate and the deploy:

    TRANSACTION  opens, ends or names a transaction the deploy already wraps
    CONTRACTION  removes schema: a drop, a rename, a column drop, or a direct
                 edit of the schema table
    DATA CHANGE  writes or removes rows
    None         anything else, including a trigger definition, whose body runs
                 only when its event happens later
    """
    words = stmt.words()
    if not words:
        return None
    first = words[0]
    if first in TRANSACTION_WORDS:
        return "TRANSACTION"
    if first == "CREATE":
        return None
    if first == "DROP":
        return "CONTRACTION"
    if first == "ALTER":
        return "CONTRACTION" if ("DROP" in words or "RENAME" in words) else None
    if first == "PRAGMA":
        return "CONTRACTION" if "WRITABLE_SCHEMA" in words else None
    if first in WRITE_WORDS or (first == "WITH" and WRITE_WORDS & set(words)):
        return "CONTRACTION" if SCHEMA_TABLES & set(words) else "DATA CHANGE"
    return None


MARKER = re.compile(r"^\s*(?:--|/\*)\s*(CONTRACTION|DATA CHANGE)\s*:", re.I)


def declared(stmt):
    """The admissions a statement's own comments make."""
    found = set()
    for comment in stmt.comments:
        for piece in comment.splitlines():
            m = MARKER.match(piece)
            if m:
                found.add(m.group(1).upper())
    return found


def deploy_check(sql):
    """Problems that stop a migrating deploy before the service is touched."""
    statements, dot_lines = split(sql)
    problems = []
    for where, text in dot_lines:
        problems.append(f"line {where}: {text[:80]}  [a sqlite3 shell command, not SQL]")
    for stmt in statements:
        if classify(stmt) == "TRANSACTION":
            problems.append(
                f"line {stmt.start_line}: {stmt.text[:80]}  [manages its own transaction; the deploy wraps it in one]"
            )
    return problems


def main(argv):
    if len(argv) != 2 or argv[1] != "deploy-check":
        print("usage: sql_statements.py deploy-check < migration.sql", file=sys.stderr)
        return 2
    problems = deploy_check(sys.stdin.read())
    for p in problems:
        print(p, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
