"""A World Championships event is numbered only as its organisers numbered it.

Both Worlds naming rules (the remediation pass and the workbook's display name)
take the championship number from the event's own name. Only a name without a
number is numbered from the year, and only for the years when the championships
ran every year and the year still gave the published number; from 2020 on the
count no longer follows the year, so a numberless event keeps its own name.
The canonical events file is also checked: no two Worlds events share a number,
and the workbook shows every Worlds event under the number the file holds.
"""
from __future__ import annotations

import csv
import importlib.util
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REMEDIATE = ROOT / "legacy_data" / "pipeline" / "05p5_remediate_canonical.py"
WORKBOOK = ROOT / "legacy_data" / "pipeline" / "build_workbook_release.py"
EVENTS = ROOT / "legacy_data" / "event_results" / "canonical_input" / "events.csv"

# The remediation pass runs on import, so its naming helpers are executed alone.
_src = REMEDIATE.read_text(encoding="utf-8")
_ns: dict = {"re": re}
exec(_src[_src.index("def _ordinal"):_src.index("_WORLDS_NAME_SIGNALS = ")], _ns)
remediate_name = _ns["_worlds_canonical_name"]

_spec = importlib.util.spec_from_file_location("build_workbook_release", WORKBOOK)
wb = importlib.util.module_from_spec(_spec)
sys.modules["build_workbook_release"] = wb
_spec.loader.exec_module(wb)


def _worlds(year: int, name: str) -> dict:
    return {"year": str(year), "event_key": f"{year}_worlds_x", "event_name": name,
            "event_type": "worlds"}


def test_a_numberless_worlds_after_2019_keeps_its_own_name():
    name = "2021 IFPA Online World Footbag Freestyle Championships"
    assert remediate_name(2021, name) == name
    assert wb._worlds_name_override(_worlds(2021, name)) is None


def test_the_published_number_wins_over_the_year():
    name = "41st IFPA WORLD FOOTBAG CHAMPIONSHIPS 2022"
    assert remediate_name(2022, name) == "41st Annual World Footbag Championships"
    assert wb._worlds_name_override(_worlds(2022, name)) == "41st Annual World Footbag Championships"


def test_a_numberless_worlds_before_2020_is_numbered_from_the_year():
    assert remediate_name(1990, "World Footbag Championships") == "11th Annual World Footbag Championships"
    assert wb._worlds_name_override(_worlds(1990, "World Footbag Championships")) == \
        "11th Annual World Footbag Championships"


def _canonical_worlds() -> list[dict]:
    with EVENTS.open(encoding="utf-8", newline="") as f:
        return [r for r in csv.DictReader(f) if r["event_type"] == "worlds" and int(r["year"]) >= 1985]


def test_no_two_canonical_worlds_share_a_number():
    seen: dict[int, str] = {}
    for r in _canonical_worlds():
        m = re.match(r"(\d+)(st|nd|rd|th) ", r["event_name"])
        if not m:
            continue
        n = int(m.group(1))
        assert n not in seen, f"{r['event_key']} and {seen[n]} are both the {m.group(0).strip()}"
        seen[n] = r["event_key"]


def test_the_workbook_shows_each_canonical_worlds_under_its_own_name():
    for r in _canonical_worlds():
        shown = wb._worlds_name_override(r) or r["event_name"]
        assert shown == r["event_name"], r["event_key"]
