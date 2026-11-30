#!/usr/bin/env python3
"""
patch_pt_v96_rename_brzezinska.py

Repair one canonical person's name: Paulina Brzezi ska -> Paulina Brzezińska
(person 135d9b99-1deb-5d4c-bd28-8c5bd60df3eb, Poland).

The "ń" was lost when the name was imported. Every source page spells her
Paulina Brzezińska: the 2012 Polish Championships 2 Square list and both 2015
Polish doubles lists; the 2016 FC Footstar page's "Brzeziñska" is the same
letter in a damaged encoding. "Paulina Brzezi ska" and "Paulina Brzezi?ska" stay
as searchable aliases, so the damaged spellings still resolve to her.

Three committed files change, and only the rows for this person:
  inputs/identity_lock/Persons_Truth_Final.csv   person_canon, person_canon_clean,
                                                 aliases_presentable, last_token
  inputs/identity_lock/Placements_ByPerson.csv   person_canon and norm on her one
                                                 placement row (team rows name her
                                                 only inside the team display text,
                                                 which is source text and stays)
  overrides/person_aliases.csv                   her two alias rows: the one that
                                                 mapped the new spelling to the
                                                 old now maps the old to the new,
                                                 and the other names the new canon

Each file is rewritten line by line: a row for any other person is copied
through byte for byte, so the diff is exactly this person's rows. Every file is
rewritten in memory and checked before any is written. A second run stops on
its pre-condition checks rather than compounding the edit; checking out the
three files is the rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v96_rename_brzezinska.py
"""

from __future__ import annotations

import csv
import io
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PT = ROOT / "inputs" / "identity_lock" / "Persons_Truth_Final.csv"
PBP = ROOT / "inputs" / "identity_lock" / "Placements_ByPerson.csv"
ALIASES = ROOT / "overrides" / "person_aliases.csv"

PID = "135d9b99-1deb-5d4c-bd28-8c5bd60df3eb"
OLD = "Paulina Brzezi ska"
QMARK = "Paulina Brzezi?ska"
NEW = "Paulina Brzezińska"
OLD_LAST = "ska"
NEW_LAST = "brzezińska"
EXPECTED_PBP_ROWS = 1
EXPECTED_ALIAS_ROWS = 2


def _emit(row: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow(row)
    return buf.getvalue()


def _rewrite(path: Path, edit, expected: int) -> str:
    """Apply `edit(header, fields) -> fields | None` to every data line of the
    file and return the new text; None means the line is not changed."""
    raw = path.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{path.name}: expected LF line endings")
    lines = raw.split("\n")
    header = next(csv.reader([lines[0]]))
    changed = 0
    out = [lines[0]]
    for line in lines[1:]:
        if PID not in line:
            out.append(line)
            continue
        fields = next(csv.reader([line]))
        new = edit(header, fields)
        if new is None:
            out.append(line)
            continue
        out.append(_emit(new))
        changed += 1
    if changed != expected:
        raise AssertionError(f"{path.name}: expected {expected} row(s) for {PID}, changed {changed}")
    return "\n".join(out)


def _pt_edit(header, f):
    r = dict(zip(header, f))
    if r["effective_person_id"] != PID:
        return None
    if r["person_canon"] != OLD or r["person_canon_clean"] != OLD:
        raise AssertionError(f"Persons_Truth: expected {OLD!r}, got {r['person_canon']!r}")
    if r["aliases_presentable"] != QMARK:
        raise AssertionError(f"Persons_Truth: unexpected aliases_presentable {r['aliases_presentable']!r}")
    if r["last_token"] != OLD_LAST:
        raise AssertionError(f"Persons_Truth: expected last_token {OLD_LAST!r}, got {r['last_token']!r}")
    r["person_canon"] = NEW
    r["person_canon_clean"] = NEW
    r["aliases_presentable"] = f"{OLD} | {QMARK}"
    r["last_token"] = NEW_LAST
    return [r[h] for h in header]


def _pbp_edit(header, f):
    r = dict(zip(header, f))
    if r["person_id"] != PID:
        return None
    if r["person_canon"] != OLD:
        raise AssertionError(f"Placements: expected {OLD!r}, got {r['person_canon']!r}")
    r["person_canon"] = NEW
    if r.get("norm") == OLD.lower():
        r["norm"] = NEW.lower()
    return [r[h] for h in header]


def _alias_edit(header, f):
    r = dict(zip(header, f))
    if r["person_id"] != PID:
        return None
    if r["alias"] == NEW and r["person_canon"] == OLD:
        r["alias"] = OLD
    elif not (r["alias"] == QMARK and r["person_canon"] == QMARK):
        raise AssertionError(
            f"person_aliases: unexpected row {r['alias']!r} -> {r['person_canon']!r}")
    r["person_canon"] = NEW
    return [r[h] for h in header]


def main() -> None:
    for p in (PT, PBP, ALIASES):
        if not p.exists():
            print(f"ERROR: {p} not found", file=sys.stderr)
            sys.exit(1)
    pending = [
        (PT, _rewrite(PT, _pt_edit, 1), 1),
        (PBP, _rewrite(PBP, _pbp_edit, EXPECTED_PBP_ROWS), EXPECTED_PBP_ROWS),
        (ALIASES, _rewrite(ALIASES, _alias_edit, EXPECTED_ALIAS_ROWS), EXPECTED_ALIAS_ROWS),
    ]
    for path, text, n in pending:
        path.write_text(text, encoding="utf-8")
        print(f"{path.relative_to(ROOT)}: {n} row(s) updated")
    print(f"Renamed {PID}: {OLD!r} -> {NEW!r}")


if __name__ == "__main__":
    main()
