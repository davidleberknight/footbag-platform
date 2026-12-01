"""
Shared post-cutover refusal for destructive seeders and loaders.

At cutover the live database becomes the single source of truth for content,
and the operator records that inside the database itself by appending a
system_config row with config_key 'post_cutover' and value_json '1'. Unlike the
host env-file marker and the env/path guards (which stay in place as defense in
depth), this marker travels with every copy, snapshot, and restore of the
database, so a seeder pointed at a restored production snapshot on any machine
still refuses before mutating anything. A destructive run against such a
database would orphan-delete admin- and member-authored rows that have no
committed seed input.

Contract, in refusal-safety order:
  - database file missing        -> allowed (a fresh build target)
  - system_config table missing  -> allowed (pre-schema or foreign file)
  - no 'post_cutover' row        -> allowed (pre-cutover database)
  - current value '1'            -> REFUSED, no bypass flag

A copy of production is refused too, before the post_cutover check: the copy
builder resets that marker, so a copy reads as pre-cutover, yet a copy is
replaced by a fresh copy and never patched. A copy carries a system_config row
with config_key 'production_copy'; a database whose copy marker cannot be read
is refused rather than taken as not a copy.

The check opens the database read-only via a URI so it can never create a
0-byte file as a side effect of probing a not-yet-built path.

Use from Python:  assert_db_pre_cutover(db_path, script_name)
Use from shell:   scripts/internal/assert-db-pre-cutover.sh <db-path> (a thin
wrapper that runs this module as a script).
"""
from __future__ import annotations

import os
import sqlite3
import sys


def db_is_post_cutover(db_path: str) -> bool:
    """True when db_path is a real database whose current 'post_cutover' config value is '1'."""
    if not os.path.isfile(db_path):
        return False
    uri = f"file:{db_path}?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True)
    except sqlite3.Error:
        return False
    try:
        # The latest recorded marker row, not the system_config_current view. The
        # view decides what is "in effect now" by discarding rows dated after the
        # reading clock, which is right for scheduled configuration and wrong for
        # this latch: a database carrying a marker written on a host whose clock
        # runs ahead of this one reads as the value that marker superseded, with
        # nothing said about it. That is the unsafe direction here, because a
        # post-cutover database would look pre-cutover and a destructive rebuild
        # would be allowed to proceed against it. Ordering answers which row was
        # appended last without consulting a clock; the rowid tiebreak covers a
        # database lacking the table's (config_key, effective_start_at) uniqueness.
        row = con.execute(
            "SELECT value_json FROM system_config"
            " WHERE config_key = 'post_cutover'"
            " ORDER BY effective_start_at DESC, rowid DESC"
            " LIMIT 1"
        ).fetchone()
    except sqlite3.Error:
        # No system_config table / view: not a platform database in the
        # post-cutover sense, so the destructive caller may proceed.
        return False
    finally:
        con.close()
    if row is None:
        return False
    # value_json holds JSON, so the marker may be stored as the number 1 or as
    # the string "1". Both mean post-cutover; reading the quoted form as
    # pre-cutover would let a destructive rebuild run against the live database.
    value = str(row[0]).strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        value = value[1:-1].strip()
    return value == "1"


PRODUCTION_COPY_CONFIG_KEY = "production_copy"


def db_is_production_copy(db_path: str) -> bool | None:
    """True when db_path is a copy of production, False when it is not, None when that cannot be read.

    A copy is the one database the post_cutover marker cannot protect: the copy
    builder resets that marker, because the copy is not itself the live source
    of truth. It is still never patched; it is replaced by a fresh copy. A
    missing file or a file with no system_config table is not a copy, matching
    the post-cutover contract; any other failure to read is reported as None so
    the caller refuses rather than guessing.
    """
    if not os.path.isfile(db_path):
        return False
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    except sqlite3.Error:
        return None
    try:
        has_table = con.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'system_config'"
        ).fetchone()[0]
        if not has_table:
            return False
        count = con.execute(
            "SELECT COUNT(*) FROM system_config WHERE config_key = ?",
            (PRODUCTION_COPY_CONFIG_KEY,),
        ).fetchone()[0]
    except sqlite3.Error:
        return None
    finally:
        con.close()
    return count > 0


def assert_not_production_copy(db_path: str, script_name: str) -> None:
    """Exit non-zero when db_path is a copy of production, or when that cannot be read."""
    state = db_is_production_copy(db_path)
    if state is False:
        return
    if state is None:
        sys.stderr.write(
            f"REFUSED: {script_name} could not read whether {db_path} is a copy of\n"
            "  production, so it will not write to it.\n"
        )
    else:
        sys.stderr.write(
            f"REFUSED: {script_name} will not run against a copy of production.\n"
            f"  database: {db_path}\n"
            "  A copy is replaced by a fresh copy, never patched or rebuilt in\n"
            "  place. There is no bypass flag.\n"
        )
    sys.exit(1)


def assert_db_pre_cutover(db_path: str, script_name: str) -> None:
    """Exit non-zero with an operator-actionable message when db_path is post-cutover or a copy of production."""
    assert_not_production_copy(db_path, script_name)
    if not db_is_post_cutover(db_path):
        return
    sys.stderr.write(
        f"REFUSED: {script_name} will not run against a post-cutover database.\n"
        f"  database: {db_path}\n"
        "  This database carries the post_cutover marker (system_config key\n"
        "  'post_cutover' = 1), meaning it is, or was copied from, the live\n"
        "  source of truth: admin- and member-authored rows in it have no\n"
        "  committed seed inputs, and a destructive rebuild or reseed would\n"
        "  silently delete them. There is no bypass flag. If this is a\n"
        "  deliberate disaster rebuild, follow the recovery procedure in\n"
        "  DEVOPS_GUIDE.md (private GitHub repo), which appends a post_cutover = 0\n"
        "  config row as an explicit out-of-band step before rebuilding.\n"
    )
    sys.exit(1)


def assert_maintainer_db_target(db_path: str, script_name: str) -> None:
    """Exit non-zero unless db_path is a maintainer-machine, pre-cutover target.

    Combined refusal for the destructive pipeline loaders: they are
    maintainer-machine tools and never run against a deployed environment
    (positive guards only, no force flag), and a maintainer-machine path can
    still hold a copy of the live database (a restored snapshot), which the
    in-database post-cutover marker travels with.
    """
    node_env = os.environ.get("NODE_ENV", "")
    footbag_env = os.environ.get("FOOTBAG_ENV", "")
    if (
        node_env == "production"
        or footbag_env in ("production", "staging")
        or os.path.abspath(str(db_path)).startswith("/srv/footbag/")
    ):
        sys.stderr.write(
            f"REFUSED: {script_name} is maintainer-machine only and never runs "
            "against production or staging. Guard tripped by "
            f"NODE_ENV={node_env!r} / FOOTBAG_ENV={footbag_env!r} / db={str(db_path)!r}.\n"
        )
        sys.exit(1)
    assert_db_pre_cutover(str(db_path), script_name)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.stderr.write("usage: db_cutover_guard.py <db-path>\n")
        sys.exit(2)
    assert_db_pre_cutover(sys.argv[1], "this destructive step")
