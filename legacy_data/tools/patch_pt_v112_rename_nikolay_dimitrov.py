#!/usr/bin/env python3
"""
patch_pt_v112_rename_nikolay_dimitrov.py

Rename Nikolai Dimitrov to Nikolay Dimitrov, as the maintainer ruled. Runs after
patch_pt_v111, which merged the two spellings into record 665be9bc.

The event pages print each spelling five times, so they do not settle the main
name. The surviving record keeps its id, so its results and stored years stay with
it. "Nikolai Dimitrov" stays as a searchable alias.

Operations:
  Persons_Truth_Final.csv    the record takes the new name; the old one becomes an alias
  Placements_ByPerson.csv    the five player rows take the new name; team rows and the
                             norm column keep the names as printed
  person_aliases.csv         the alias row follows the new name; the old name gains one
  identity_review_queue.csv  the merge ruling states the main name

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks; checking out the four files is the
rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v112_rename_nikolay_dimitrov.py
"""

from __future__ import annotations

import csv
import io
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from pipeline.identity.alias_resolver import normalize_name  # noqa: E402

PT = ROOT / "inputs" / "identity_lock" / "Persons_Truth_Final.csv"
PBP = ROOT / "inputs" / "identity_lock" / "Placements_ByPerson.csv"
DISPLAY = ROOT / "inputs" / "identity_lock" / "Person_Display_Names_v1.csv"
ALIASES = ROOT / "overrides" / "person_aliases.csv"
REGISTER = ROOT / "overrides" / "identity_review_queue.csv"
DELIM = " | "
NOTE = "another spelling of the same player; ruled one person on evidence beyond the name"

PID = "665be9bc-511c-58b2-9ae5-e1565cdcaf37"
MERGED_PID = "1be28575-1f62-5fd3-9083-e577f288d388"
OLD, NEW = "Nikolai Dimitrov", "Nikolay Dimitrov"
PLAYER_ROWS = 5
REGISTER_OLD = f"Merged into {OLD}."
REGISTER_NEW = f"Merged into this record, whose main name the maintainer then ruled to be {NEW}."


def _emit(row: dict[str, str], header: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow([row[h] for h in header])
    return buf.getvalue()


def _load(path: Path) -> tuple[list[str], list[str]]:
    raw = path.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{path.name}: expected LF line endings")
    lines = raw.split("\n")
    return next(csv.reader([lines[0]])), lines


def _row(header: list[str], line: str) -> dict[str, str]:
    return dict(zip(header, next(csv.reader([line]))))


def rename_persons_truth() -> str:
    header, lines = _load(PT)
    if any(line.startswith(MERGED_PID) for line in lines):
        raise AssertionError("persons truth: the two spellings are not merged yet; run patch_pt_v111 first")
    at = [i for i, line in enumerate(lines) if line.startswith(PID + ",")]
    if len(at) != 1:
        raise AssertionError(f"persons truth: {len(at)} rows for {PID}, expected 1")
    r = _row(header, lines[at[0]])
    if r["person_canon"] != OLD or r["person_canon_clean"] != OLD:
        raise AssertionError(f"persons truth: expected {OLD!r}, got {r['person_canon']!r} (already renamed?)")
    aliases = {p.strip() for p in r["aliases_presentable"].split("|") if p.strip()}
    r.update(person_canon=NEW, person_canon_clean=NEW,
             aliases_presentable=DELIM.join(sorted((aliases - {NEW}) | {OLD})))
    lines[at[0]] = _emit(r, header)
    return "\n".join(lines)


def rename_placements() -> str:
    header, lines = _load(PBP)
    renamed = 0
    for i, line in enumerate(lines[1:], 1):
        if PID not in line:
            continue
        r = _row(header, line)
        if r["person_id"] != PID:
            continue
        if r["person_canon"] != OLD:
            raise AssertionError(f"placements: expected {OLD!r}: {line[:120]}")
        r["person_canon"] = NEW
        lines[i] = _emit(r, header)
        renamed += 1
    if renamed != PLAYER_ROWS:
        raise AssertionError(f"placements: renamed {renamed} rows, expected {PLAYER_ROWS}")
    return "\n".join(lines)


def rename_aliases() -> str:
    header, lines = _load(ALIASES)
    body = [line for line in lines if line]
    for i, line in enumerate(body[1:], 1):
        r = _row(header, line)
        if normalize_name(r["alias"]) == normalize_name(OLD):
            raise AssertionError(f"alias {OLD!r} already exists")
        if r["person_id"] == PID:
            r["person_canon"] = NEW
            body[i] = _emit(r, header)
    body.append(_emit(dict(zip(header, [OLD, PID, NEW, "verified", NOTE])), header))
    return "\n".join(body) + "\n"


def amend_register() -> str:
    text = REGISTER.read_bytes().decode("utf-8")
    if text.count(REGISTER_OLD) != 1:
        raise AssertionError(f"register: {text.count(REGISTER_OLD)} rulings end {REGISTER_OLD!r}, expected 1")
    return text.replace(REGISTER_OLD, REGISTER_NEW)


def main() -> None:
    for p in (PT, PBP, DISPLAY, ALIASES, REGISTER):
        if not p.exists():
            print(f"ERROR: {p} not found; it is committed, restore it from git", file=sys.stderr)
            sys.exit(1)
    if PID in DISPLAY.read_text(encoding="utf-8"):
        raise AssertionError(f"{DISPLAY.name} names the renamed record")
    pending = {PT: rename_persons_truth(), PBP: rename_placements(),
               ALIASES: rename_aliases(), REGISTER: amend_register()}
    for path, text in pending.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"{path.relative_to(ROOT)}: written")


if __name__ == "__main__":
    main()
