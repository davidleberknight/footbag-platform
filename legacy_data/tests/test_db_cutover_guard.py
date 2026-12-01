"""
Shared in-database post-cutover refusal for destructive seeders and loaders.

At cutover the operator appends a system_config row with config_key
'post_cutover' and value_json '1' to the live database. Unlike the host
env-file marker, this marker travels with every copy, snapshot, and restore of
the database file, so a destructive seeder pointed at a restored production
snapshot refuses before any mutation, on any machine, with no bypass flag.
scripts/lib/db_cutover_guard.py is the single implementation;
scripts/internal/assert-db-pre-cutover.sh is its shell entry.

Contract pinned here: missing file, missing system_config table, and no marker
row are all allowed (pre-cutover / fresh-build targets); a current value of '1'
is refused; a later-effective '0' row (the deliberate out-of-band disaster-
rebuild step) supersedes the '1' and is allowed again; and the probe opens
read-only, so checking a nonexistent path never creates a file.

The wiring tests pin that each destructive consumer actually invokes the guard:
deleting the call cannot pass silently.

Run from repo root:
    python -m pytest legacy_data/tests/test_db_cutover_guard.py -v
"""
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
GUARD_PY = REPO_ROOT / "scripts" / "lib" / "db_cutover_guard.py"
GUARD_SH = REPO_ROOT / "scripts" / "internal" / "assert-db-pre-cutover.sh"

SYSTEM_CONFIG_DDL = """
CREATE TABLE system_config (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  config_key         TEXT NOT NULL,
  value_json         TEXT NOT NULL,
  effective_start_at TEXT NOT NULL,
  reason_text        TEXT NOT NULL,
  changed_by_member_id TEXT,
  UNIQUE (config_key, effective_start_at)
);
CREATE VIEW system_config_current AS
SELECT s.*
FROM system_config s
WHERE s.effective_start_at = (
  SELECT MAX(s2.effective_start_at)
  FROM system_config s2
  WHERE s2.config_key = s.config_key
    AND s2.effective_start_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
"""


def make_db(path, marker_rows=()):
    con = sqlite3.connect(path)
    con.executescript(SYSTEM_CONFIG_DDL)
    for i, (value, effective) in enumerate(marker_rows):
        con.execute(
            "INSERT INTO system_config (id, created_at, config_key, value_json,"
            " effective_start_at, reason_text) VALUES (?, ?, 'post_cutover', ?, ?, ?)",
            (f"cfg_test_{i}", effective, value, effective, "test fixture"),
        )
    con.commit()
    con.close()


def run_guard(db_path, entry=GUARD_SH):
    cmd = ["bash", str(entry)] if entry == GUARD_SH else ["python3", str(entry)]
    return subprocess.run(
        cmd + [str(db_path)], capture_output=True, text=True
    )


def test_allows_a_missing_database_file(tmp_path):
    # A fresh-build target does not exist yet.
    result = run_guard(tmp_path / "no-such.db")
    assert result.returncode == 0


def test_probing_a_missing_path_creates_no_file(tmp_path):
    target = tmp_path / "no-such.db"
    run_guard(target)
    assert not target.exists()


def test_allows_a_database_without_system_config(tmp_path):
    db = tmp_path / "bare.db"
    sqlite3.connect(db).close()
    result = run_guard(db)
    assert result.returncode == 0


def test_allows_a_pre_cutover_database(tmp_path):
    db = tmp_path / "pre.db"
    make_db(db)
    result = run_guard(db)
    assert result.returncode == 0


def test_refuses_a_marked_database(tmp_path):
    db = tmp_path / "marked.db"
    make_db(db, marker_rows=[("1", "2026-01-01T00:00:00.000Z")])
    result = run_guard(db)
    assert result.returncode != 0
    assert "post-cutover" in result.stderr
    assert "no bypass" in result.stderr


@pytest.mark.parametrize("stored", ['"1"', ' "1" ', '"1 "'])
def test_refuses_a_marker_stored_as_a_json_string(tmp_path, stored):
    # value_json holds JSON, so the marker can arrive as the string "1" as
    # readily as the number 1, with whitespace outside or inside the quotes.
    # Reading the quoted form as pre-cutover would let a destructive rebuild
    # run against the live database.
    db = tmp_path / "quoted.db"
    make_db(db, marker_rows=[(stored, "2026-01-01T00:00:00.000Z")])
    result = run_guard(db)
    assert result.returncode != 0, f"allowed marker {stored!r}"
    assert "post-cutover" in result.stderr


def test_a_quoted_zero_marker_is_still_pre_cutover(tmp_path):
    db = tmp_path / "quoted-zero.db"
    make_db(db, marker_rows=[('"0"', "2026-01-01T00:00:00.000Z")])
    assert run_guard(db).returncode == 0


def test_refuses_via_the_python_entry_too(tmp_path):
    db = tmp_path / "marked.db"
    make_db(db, marker_rows=[("1", "2026-01-01T00:00:00.000Z")])
    result = run_guard(db, entry=GUARD_PY)
    assert result.returncode != 0
    assert "post-cutover" in result.stderr


def make_copy(path):
    """A copy of production as the copy builder leaves it: post_cutover reset to '0', the copy row present."""
    make_db(path, marker_rows=[("0", "2026-01-01T00:00:00.000Z")])
    con = sqlite3.connect(path)
    con.execute(
        "INSERT INTO system_config (id, created_at, config_key, value_json,"
        " effective_start_at, reason_text) VALUES ('cfg_copy', ?, 'production_copy', ?, ?, ?)",
        ("2026-02-01T00:00:00.000Z", '"2026-02-01T00:00:00.000Z"', "2026-02-01T00:00:00.000Z", "test fixture"),
    )
    con.commit()
    con.close()


@pytest.mark.parametrize("entry", [GUARD_SH, GUARD_PY])
def test_refuses_a_copy_of_production(tmp_path, entry):
    # A copy reads as pre-cutover, because the copy builder resets post_cutover,
    # so without its own check a seeder or a reset would patch or wipe it.
    db = tmp_path / "copy.db"
    make_copy(db)
    result = run_guard(db, entry=entry)
    assert result.returncode != 0
    assert "copy of production" in result.stderr


def test_refuses_a_database_whose_copy_marker_cannot_be_read(tmp_path):
    # A file that is not a database at all is never taken as "not a copy".
    db = tmp_path / "garbage.db"
    db.write_bytes(b"this is not a database, but it is long enough to have a header" * 4)
    result = run_guard(db)
    assert result.returncode != 0
    assert "could not read whether" in result.stderr


def test_a_reset_marker_without_the_copy_row_is_still_allowed(tmp_path):
    # The deliberate out-of-band reversal leaves a '0' row on production's own
    # database; only the copy row marks a copy.
    db = tmp_path / "reverted-own.db"
    make_db(db, marker_rows=[("0", "2026-01-01T00:00:00.000Z")])
    assert run_guard(db).returncode == 0


def test_a_later_zero_row_supersedes_the_marker(tmp_path):
    # The deliberate disaster-rebuild step appends a '0' row; append-only
    # reversal, no UPDATE.
    db = tmp_path / "reverted.db"
    make_db(
        db,
        marker_rows=[
            ("1", "2026-01-01T00:00:00.000Z"),
            ("0", "2026-02-01T00:00:00.000Z"),
        ],
    )
    result = run_guard(db)
    assert result.returncode == 0


def _iso_hours_from_now(hours):
    stamp = datetime.now(timezone.utc) + timedelta(hours=hours)
    return stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{stamp.microsecond // 1000:03d}Z"


def test_refuses_a_marker_dated_ahead_of_the_reading_clock(tmp_path):
    # The database travels between hosts, and the clock that wrote the marker is
    # not the clock that reads it: a snapshot restored onto a machine running
    # behind the writer, or a workstation whose hypervisor steps its clock back at
    # a time resync, both present a marker dated in the reader's future. Deciding
    # what is current by discarding those rows answers with the row the marker
    # superseded and says nothing about having done so, which here means a
    # post-cutover database reading as a fresh one and a destructive rebuild
    # proceeding against it.
    db = tmp_path / "ahead.db"
    make_db(
        db,
        marker_rows=[
            ("0", "2026-01-01T00:00:00.000Z"),
            ("1", _iso_hours_from_now(1)),
        ],
    )
    result = run_guard(db)
    assert result.returncode != 0
    assert "post-cutover" in result.stderr


def test_a_reversal_dated_ahead_of_the_reading_clock_still_supersedes(tmp_path):
    # The same rule in the permissive direction: the last row appended wins
    # whichever side of the reader's clock it was written on.
    db = tmp_path / "ahead-reversed.db"
    make_db(
        db,
        marker_rows=[
            ("1", "2026-01-01T00:00:00.000Z"),
            ("0", _iso_hours_from_now(1)),
        ],
    )
    result = run_guard(db)
    assert result.returncode == 0


def executable_lines(path):
    return "\n".join(
        line
        for line in Path(path).read_text().splitlines()
        if not line.lstrip().startswith("#")
    )


def test_curator_seeder_wires_the_guard():
    body = executable_lines(REPO_ROOT / "scripts" / "seed_fh_curator.py")
    assert "assert_db_pre_cutover(db_path" in body


def test_freestyle_assert_script_wires_the_guard():
    body = executable_lines(REPO_ROOT / "freestyle" / "_assert_dev_db.sh")
    assert "assert-db-pre-cutover.sh" in body


def test_reset_local_db_wires_the_guard_before_any_phase():
    script = (REPO_ROOT / "scripts" / "reset-local-db.sh").read_text()
    lines = script.splitlines()
    guard_line = next(
        i for i, line in enumerate(lines)
        if "assert-db-pre-cutover.sh" in line and not line.lstrip().startswith("#")
    )
    slate_line = next(i for i, line in enumerate(lines) if "phase_slate()" in line)
    assert guard_line < slate_line, (
        "the cutover guard must run at top level before the slate phase that deletes the DB"
    )


@pytest.mark.parametrize(
    "rel", ["scale9_load.py", "scale10_load.py", "scale11_load.py", "scale9_cadence_fix.py"]
)
def test_freestyle_prose_patch_scripts_guard_before_connecting(rel):
    # These patch the local database at a fixed path, so only the wiring can be
    # pinned: the guard runs before the first connection that could write.
    body = executable_lines(REPO_ROOT / "scripts" / rel)
    guard_at = body.find(f'assert_db_pre_cutover(str(DB), "{rel}")')
    connect_at = body.find("sqlite3.connect(DB)")
    assert guard_at != -1, f"{rel} does not call the shared guard"
    assert connect_at != -1 and guard_at < connect_at, f"{rel} connects before the guard runs"


def test_legacy_member_loader_wires_the_guard():
    body = executable_lines(
        REPO_ROOT / "legacy_data" / "member_data_scripts" / "load_legacy_export.py"
    )
    assert "assert_db_pre_cutover(args.db" in body


# ── Combined maintainer-machine + post-cutover refusal ────────────────────────
#
# The destructive historical-pipeline loaders are maintainer-machine tools: they
# never run against a deployed environment, and a maintainer-machine path can
# still hold a restored copy of the live database, which the in-database marker
# travels with. assert_maintainer_db_target refuses both cases before any
# mutation, with no bypass flag.


def _guard_module():
    import sys
    lib = str(REPO_ROOT / "scripts" / "lib")
    if lib not in sys.path:
        sys.path.insert(0, lib)
    import db_cutover_guard
    return db_cutover_guard


def _clean_guard_env(monkeypatch):
    monkeypatch.delenv("NODE_ENV", raising=False)
    monkeypatch.delenv("FOOTBAG_ENV", raising=False)


def test_maintainer_target_refuses_production_node_env(tmp_path, monkeypatch):
    _clean_guard_env(monkeypatch)
    monkeypatch.setenv("NODE_ENV", "production")
    with pytest.raises(SystemExit):
        _guard_module().assert_maintainer_db_target(str(tmp_path / "any.db"), "a loader")


def test_maintainer_target_refuses_staging_footbag_env(tmp_path, monkeypatch):
    _clean_guard_env(monkeypatch)
    monkeypatch.setenv("FOOTBAG_ENV", "staging")
    with pytest.raises(SystemExit):
        _guard_module().assert_maintainer_db_target(str(tmp_path / "any.db"), "a loader")


def test_maintainer_target_refuses_a_deployed_host_path(monkeypatch):
    _clean_guard_env(monkeypatch)
    with pytest.raises(SystemExit):
        _guard_module().assert_maintainer_db_target("/srv/footbag/database/footbag.db", "a loader")


def test_maintainer_target_refuses_a_marked_database(tmp_path, monkeypatch):
    _clean_guard_env(monkeypatch)
    db = tmp_path / "marked.db"
    make_db(db, marker_rows=[("1", "2026-01-01T00:00:00.000Z")])
    with pytest.raises(SystemExit):
        _guard_module().assert_maintainer_db_target(str(db), "a loader")


def test_maintainer_target_refuses_a_copy_of_production(tmp_path, monkeypatch):
    # A copy on a maintainer machine is local and reads pre-cutover, so only the
    # copy check stops a pipeline loader from patching it.
    _clean_guard_env(monkeypatch)
    db = tmp_path / "copy.db"
    make_copy(db)
    with pytest.raises(SystemExit):
        _guard_module().assert_maintainer_db_target(str(db), "a loader")


def test_maintainer_target_allows_a_local_pre_cutover_database(tmp_path, monkeypatch):
    _clean_guard_env(monkeypatch)
    db = tmp_path / "pre.db"
    make_db(db)
    _guard_module().assert_maintainer_db_target(str(db), "a loader")  # returns, no exit


# Every destructive pipeline loader wires the combined refusal so a direct
# invocation (outside reset-local-db.sh / run_pipeline.sh) is protected too.
GUARDED_PIPELINE_LOADERS = [
    "legacy_data/clubs/scripts/06_cutover_pre_populated_clubs.py",
    "legacy_data/clubs/scripts/07_load_bootstrap_leaders.py",
    "legacy_data/clubs/scripts/07a_load_bootstrap_leader_signals.py",
    "legacy_data/event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py",
    "legacy_data/event_results/scripts/09_load_enrichment_to_sqlite.py",
    "legacy_data/scripts/load_name_variants_seed.py",
    "legacy_data/scripts/load_given_name_variants_to_sqlite.py",
]


@pytest.mark.parametrize("rel", GUARDED_PIPELINE_LOADERS)
def test_destructive_pipeline_loader_wires_the_combined_refusal(rel):
    body = executable_lines(REPO_ROOT / rel)
    assert "assert_maintainer_db_target(" in body


def test_run_pipeline_wires_the_guard_before_any_load_phase():
    script = (REPO_ROOT / "legacy_data" / "run_pipeline.sh").read_text()
    lines = script.splitlines()
    guard_line = next(
        i for i, line in enumerate(lines)
        if "db_cutover_guard.py" in line and not line.lstrip().startswith("#")
    )
    first_load_line = next(i for i, line in enumerate(lines) if "load_club_members_seed.py" in line)
    assert guard_line < first_load_line, (
        "the cutover guard must run at top level before any phase that mutates the DB"
    )


def test_bootstrap_leader_loader_refuses_a_marked_database_end_to_end(tmp_path):
    import os
    db = tmp_path / "marked.db"
    make_db(db, marker_rows=[("1", "2026-01-01T00:00:00.000Z")])
    env = {k: v for k, v in os.environ.items() if k not in ("NODE_ENV", "FOOTBAG_ENV")}
    result = subprocess.run(
        [
            "python3",
            str(REPO_ROOT / "legacy_data" / "clubs" / "scripts" / "07_load_bootstrap_leaders.py"),
            "--db", str(db),
        ],
        capture_output=True, text=True, cwd=REPO_ROOT, env=env,
    )
    assert result.returncode != 0
    assert "post-cutover" in result.stderr


# ── Freestyle rebuild loaders open through the shared guard ───────────────────
#
# Every freestyle loader that wipes and reloads a freestyle table opens its target
# database through scripts/_freestyle_db.open_freestyle_db, so the same post-cutover
# refusal run_freestyle.sh applies once up front also protects a loader run directly,
# outside the orchestrator. The read-only QC loaders never mutate the database and
# are intentionally not in this set.

FREESTYLE_WRITE_LOADERS = [
    "freestyle/loaders/10_load_freestyle_records_to_sqlite.py",
    "freestyle/loaders/11_load_consecutive_records_to_sqlite.py",
    "freestyle/loaders/17_load_trick_dictionary.py",
    "freestyle/loaders/19_load_red_additions.py",
    "freestyle/loaders/20_link_footbag_org_sources.py",
    "freestyle/loaders/21_load_footbag_org_pending_tricks.py",
    "freestyle/loaders/21a_load_alias_additions.py",
    "freestyle/loaders/21b_apply_alias_overrides.py",
    "freestyle/loaders/26_load_symbolic_grammar.py",
]


def _open_freestyle_db():
    import sys
    scripts = str(REPO_ROOT / "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from _freestyle_db import open_freestyle_db
    return open_freestyle_db


def test_open_freestyle_db_refuses_a_marked_database(tmp_path):
    db = tmp_path / "marked.db"
    make_db(db, marker_rows=[("1", "2026-01-01T00:00:00.000Z")])
    with pytest.raises(SystemExit):
        _open_freestyle_db()(str(db), "a freestyle rebuild loader")


def test_open_freestyle_db_allows_a_pre_cutover_database(tmp_path):
    db = tmp_path / "pre.db"
    make_db(db)
    conn = _open_freestyle_db()(str(db), "a freestyle rebuild loader")
    conn.close()  # returns a usable connection, not a refusal


@pytest.mark.parametrize("rel", FREESTYLE_WRITE_LOADERS)
def test_freestyle_write_loader_opens_through_the_guard(rel):
    body = executable_lines(REPO_ROOT / rel)
    assert "open_freestyle_db(" in body
