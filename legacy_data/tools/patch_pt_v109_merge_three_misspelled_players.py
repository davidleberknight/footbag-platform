#!/usr/bin/env python3
"""
patch_pt_v109_merge_three_misspelled_players.py

Merges three misspelled person records into the players they are.

An event page can give its results twice: as text typed by the organiser, and as a
list linked to player accounts. In these contests the typed text misspells the
name, and the linked list names the player at the same place:

    Damian Gielnicky     2. Damian Gielnicki (Poland)        2008 Worlds, sick 3
    Sergey Kozlow        5. Sergey Kozlov (Russia)           2008 Worlds, shred 30
    Chrisoph Larndorfer  6. Christoph Larndorfer (Austria)   2007 Austrian, shred 30

The 2008 Worlds page also types "Damian Gielnicky" 2nd in its request contest, which
has no linked list; it is the same misspelling on the same page.

The misspelled and the real record never share a contest.

Operations:
  Persons_Truth_Final.csv    the survivor absorbs the misspelling as an alias; the
                             misspelled row is deleted
  Placements_ByPerson.csv    the misspelled rows move to the survivor; the norm
                             column keeps the printed spelling
  person_aliases.csv         each misspelling gains a verified row to the survivor
  identity_review_queue.csv  each merge is recorded as a ruled pair

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks; checking out the four files is the
rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v109_merge_three_misspelled_players.py
"""

from __future__ import annotations

import csv
import io
import sys
from dataclasses import dataclass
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
NOTE = "misspelling of the same player; the page's account-linked list names the player at that place"


@dataclass(frozen=True)
class Merge:
    survivor_pid: str
    canon: str
    doomed_pid: str
    doomed_canon: str
    rows: int
    reason: str


MERGES = (
    Merge("ac1268dc-a961-568f-860e-63e9ea815c01", "Damian Gielnicki",
          "4f3f0a36-17ce-5f54-92aa-ecbcfa4fe8e2", "Damian Gielnicky", 2,
          "One person: the 2008 Worlds page misspells the name in its typed request and sick 3 results, "
          "both 2nd, and its account-linked list names Damian Gielnicki (Poland) 2nd in sick 3; "
          "the request contest has no linked list."),
    Merge("1aec03b5-8a32-5e4f-b48b-067c6c26d8dc", "Sergey Kozlov",
          "e2e64ec8-d0c0-5352-93a4-2975ea456f53", "Sergey Kozlow", 1,
          "One person: the 2008 Worlds page misspells the name in its typed shred 30 results, "
          "and its account-linked list names Sergey Kozlov (Russia) at the same 5th place."),
    Merge("394a211f-8a34-5966-9187-defb845177d3", "Christopher Larndorfer",
          "4cbec9a2-d07a-5400-b645-ce6e573e93b2", "Chrisoph Larndorfer", 1,
          "One person: the 2007 Austrian page misspells the name in its typed shred 30 results, "
          "and its account-linked list names Christoph Larndorfer (Austria), a verified alias, at the same 6th place."),
)
DOOMED = {m.doomed_pid: m for m in MERGES}


def _emit(row: dict[str, str], header: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow([row[h] for h in header])
    return buf.getvalue()


def _pipe(value: str) -> set[str]:
    return {p.strip() for p in (value or "").split("|") if p.strip()}


def _load(path: Path) -> tuple[list[str], list[str]]:
    raw = path.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{path.name}: expected LF line endings")
    lines = raw.split("\n")
    return next(csv.reader([lines[0]])), lines


def _row(header: list[str], line: str) -> dict[str, str]:
    return dict(zip(header, next(csv.reader([line]))))


def merge_persons_truth() -> str:
    header, lines = _load(PT)
    ids = {m.survivor_pid for m in MERGES} | set(DOOMED)
    at = {line.split(",", 1)[0]: i for i, line in enumerate(lines) if line.split(",", 1)[0] in ids}
    for m in MERGES:
        if m.doomed_pid not in at or m.survivor_pid not in at:
            raise AssertionError(f"persons truth: {m.doomed_canon!r} or {m.canon!r} missing (already merged?)")
        s, d = _row(header, lines[at[m.survivor_pid]]), _row(header, lines[at[m.doomed_pid]])
        if s["person_canon"] != m.canon or d["person_canon"] != m.doomed_canon:
            raise AssertionError(f"persons truth: unexpected names {s['person_canon']!r}, {d['person_canon']!r}")
        if d["legacyid"].strip() or d["exclusion_reason"].strip():
            raise AssertionError(f"{m.doomed_canon} carries an account link or an exclusion")
        s["player_ids_seen"] = DELIM.join(sorted(_pipe(s["player_ids_seen"]) | _pipe(d["player_ids_seen"])))
        s["player_names_seen"] = DELIM.join(sorted(_pipe(s["player_names_seen"]) | _pipe(d["player_names_seen"])))
        s["aliases_presentable"] = DELIM.join(sorted(_pipe(s["aliases_presentable"]) | {m.doomed_canon}))
        lines[at[m.survivor_pid]] = _emit(s, header)
    gone = {at[pid] for pid in DOOMED}
    return "\n".join(line for i, line in enumerate(lines) if i not in gone)


def move_placements() -> str:
    header, lines = _load(PBP)
    by_name = {m.doomed_canon: m for m in MERGES}
    moved = dict.fromkeys(DOOMED, 0)
    for i, line in enumerate(lines[1:], 1):
        if not any(m.doomed_canon in line or m.doomed_pid in line for m in MERGES):
            continue
        r = _row(header, line)
        m = by_name.get(r["person_canon"])
        if m is None or r["competitor_type"] != "player" or r["person_id"] not in ("", m.doomed_pid):
            raise AssertionError(f"placements: unexpected use of a misspelled record: {line[:120]}")
        r.update(person_id=m.survivor_pid, person_canon=m.canon, person_unresolved="")
        lines[i] = _emit(r, header)
        moved[m.doomed_pid] += 1
    for m in MERGES:
        if moved[m.doomed_pid] != m.rows:
            raise AssertionError(f"placements for {m.doomed_canon}: {moved[m.doomed_pid]} rows, expected {m.rows}")
    return "\n".join(lines)


def add_aliases() -> str:
    header, lines = _load(ALIASES)
    held = {normalize_name(_row(header, line)["alias"]) for line in lines[1:] if line}
    body = [line for line in lines if line]
    for m in MERGES:
        if normalize_name(m.doomed_canon) in held:
            raise AssertionError(f"alias {m.doomed_canon!r} is already in the file")
        body.append(_emit(dict(zip(header, [m.doomed_canon, m.survivor_pid, m.canon, "verified", NOTE])), header))
    return "\n".join(body) + "\n"


def add_register_rows() -> str:
    header, lines = _load(REGISTER)
    body = [line for line in lines if line]
    rows = [_row(header, line) for line in body[1:]]
    ruled = {frozenset((normalize_name(r["alias_name"]), normalize_name(r["canon_name"]))) for r in rows}
    number = max(int(r["pair_id"].split("-")[1]) for r in rows)
    for m in MERGES:
        if frozenset((normalize_name(m.doomed_canon), normalize_name(m.canon))) in ruled:
            raise AssertionError(f"register already rules {m.doomed_canon!r} and {m.canon!r}")
        number += 1
        row = dict.fromkeys(header, "")
        row.update(pair_id=f"R-{number}", alias_name=m.doomed_canon, canon_name=m.canon, alias_pid=m.doomed_pid,
                   canon_pid=m.survivor_pid, evidence_needed="none", status="SAME",
                   notes=f"{m.reason} Merged into {m.canon}.")
        body.append(_emit(row, header))
    return "\n".join(body) + "\n"


def main() -> None:
    for p in (PT, PBP, DISPLAY, ALIASES, REGISTER):
        if not p.exists():
            print(f"ERROR: {p} not found; it is committed, restore it from git", file=sys.stderr)
            sys.exit(1)
    if any(pid in DISPLAY.read_text(encoding="utf-8") for pid in DOOMED):
        raise AssertionError(f"{DISPLAY.name} names a misspelled record")
    pending = {PT: merge_persons_truth(), PBP: move_placements(),
               ALIASES: add_aliases(), REGISTER: add_register_rows()}
    for path in (PT, PBP, ALIASES):
        if any(pid in pending[path] for pid in DOOMED):
            raise AssertionError(f"{path.name} would still name a misspelled record")
    for path, text in pending.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"{path.relative_to(ROOT)}: written")


if __name__ == "__main__":
    main()
