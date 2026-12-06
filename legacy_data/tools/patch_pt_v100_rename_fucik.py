#!/usr/bin/env python3
"""
patch_pt_v100_rename_fucik.py

Repair one canonical person's name: Petr Fuèík -> Petr Fučík
(person 384c1fd0-bc17-53d8-9680-55b03876dddf, Czech Republic).

The legacy footbag.org pages stored Czech text in the Central European
encoding (ISO-8859-2) and it was read as Western, so "č" arrived as "è".
Reading the stored bytes as ISO-8859-2 restores Petr Fučík. His eight
results are Singles Net at the Czech Footbag Championships and the Refaski
Cup in Tábor, 2020 to 2025. "Petr Fuèík" and "PETR FUCIK" stay as searchable
aliases, so the damaged and capitalised spellings still resolve to him.

Three committed files change, and only the rows for this person:
  inputs/identity_lock/Persons_Truth_Final.csv   person_canon, person_canon_clean,
                                                 aliases_presentable, last_token
  inputs/identity_lock/Placements_ByPerson.csv   person_canon and norm on his
                                                 eight placement rows
  overrides/person_aliases.csv                   his alias row names the new
                                                 canon, and a row is added mapping
                                                 the damaged spelling to him

Each file is rewritten line by line: a row for any other person is copied
through byte for byte, so the diff is exactly this person's rows. Every file is
rewritten in memory and checked before any is written. A second run stops on
its pre-condition checks rather than compounding the edit; checking out the
three files is the rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v100_rename_fucik.py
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

PID = "384c1fd0-bc17-53d8-9680-55b03876dddf"
OLD = "Petr Fuèík"
NEW = "Petr Fučík"
UPPER = "PETR FUCIK"
OLD_LAST = "fuèík"
NEW_LAST = "fučík"
OLD_NORM = "petr fueik"
NEW_NORM = "petr fucik"
ASCII_ALIAS = "Petr Fucik"
EXPECTED_PBP_ROWS = 8
EXPECTED_ALIAS_ROWS = 1


def _emit(row: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow(row)
    return buf.getvalue()


def _rewrite(path: Path, edit, expected: int, append: list[list[str]] | None = None) -> str:
    """Apply `edit(header, fields) -> fields | None` to every data line of the
    file and return the new text; None means the line is not changed. Rows in
    `append` are added after the last data line."""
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
    if append:
        trailing = out[-1] == ""
        if trailing:
            out.pop()
        out.extend(_emit(r) for r in append)
        if trailing:
            out.append("")
    return "\n".join(out)


def _pt_edit(header, f):
    r = dict(zip(header, f))
    if r["effective_person_id"] != PID:
        return None
    if r["person_canon"] != OLD or r["person_canon_clean"] != OLD:
        raise AssertionError(f"Persons_Truth: expected {OLD!r}, got {r['person_canon']!r}")
    if r["aliases_presentable"] != "":
        raise AssertionError(f"Persons_Truth: unexpected aliases_presentable {r['aliases_presentable']!r}")
    if r["last_token"] != OLD_LAST:
        raise AssertionError(f"Persons_Truth: expected last_token {OLD_LAST!r}, got {r['last_token']!r}")
    r["person_canon"] = NEW
    r["person_canon_clean"] = NEW
    r["aliases_presentable"] = f"{OLD} | {UPPER}"
    r["last_token"] = NEW_LAST
    return [r[h] for h in header]


def _pbp_edit(header, f):
    r = dict(zip(header, f))
    if r["person_id"] != PID:
        return None
    if r["person_canon"] != OLD or r["norm"] != OLD_NORM:
        raise AssertionError(f"Placements: expected {OLD!r}/{OLD_NORM!r}, got {r['person_canon']!r}/{r['norm']!r}")
    r["person_canon"] = NEW
    r["norm"] = NEW_NORM
    return [r[h] for h in header]


def _alias_edit(header, f):
    r = dict(zip(header, f))
    if r["person_id"] != PID:
        return None
    if not (r["alias"] == ASCII_ALIAS and r["person_canon"] == OLD):
        raise AssertionError(
            f"person_aliases: unexpected row {r['alias']!r} -> {r['person_canon']!r}")
    r["person_canon"] = NEW
    return [r[h] for h in header]


def main() -> None:
    for p in (PT, PBP, ALIASES):
        if not p.exists():
            print(f"ERROR: {p} not found", file=sys.stderr)
            sys.exit(1)
    alias_header = next(csv.reader([ALIASES.read_text(encoding="utf-8").split("\n", 1)[0]]))
    if alias_header != ["alias", "person_id", "person_canon", "status", "notes"]:
        raise AssertionError(f"person_aliases: unexpected header {alias_header}")
    damaged_alias = [OLD, PID, NEW, "verified",
                     "mojibake: ISO-8859-2 read as Western, è for č"]
    pending = [
        (PT, _rewrite(PT, _pt_edit, 1), 1),
        (PBP, _rewrite(PBP, _pbp_edit, EXPECTED_PBP_ROWS), EXPECTED_PBP_ROWS),
        (ALIASES, _rewrite(ALIASES, _alias_edit, EXPECTED_ALIAS_ROWS, [damaged_alias]),
         EXPECTED_ALIAS_ROWS + 1),
    ]
    for path, text, n in pending:
        path.write_text(text, encoding="utf-8")
        print(f"{path.relative_to(ROOT)}: {n} row(s) updated or added")
    print(f"Renamed {PID}: {OLD!r} -> {NEW!r}")


if __name__ == "__main__":
    main()
