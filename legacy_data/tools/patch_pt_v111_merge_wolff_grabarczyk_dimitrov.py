#!/usr/bin/env python3
"""
patch_pt_v111_merge_wolff_grabarczyk_dimitrov.py

Merges four person records into the three players they are: Andy and Andi Wolff into
Andreas Wolff, Kuba into Jakub Grabarczyk, and Nikolay into Nikolai Dimitrov.

A similar name is not enough on its own. Each record plays doubles with the regular
partners of the real player, and no two of the names share a contest:

    Andy Wolff        Henning Goetzke, Max Gerhardt
    Andi Wolff        Uli Haase, Eurik Lindner, Lisa Uebele, Sophie Andrey, Darwins Mora
    Kuba Grabarczyk   Damian Gielnicki, Pawel Rozek, Marcin Czech
    Nikolay Dimitrov  Teodora Angelova

Kuba is the Polish short form of Jakub, and the legacy account of Jakub Grabarczyk is
named "quba".

Operations:
  Persons_Truth_Final.csv    each survivor absorbs the other names as aliases; the
                             merged rows are deleted
  Placements_ByPerson.csv    every row naming a merged record carries the survivor's
                             id; a team row and the norm column keep the names as
                             printed
  person_aliases.csv         alias rows follow the survivor, and each name keeps or
                             gains a verified row
  identity_review_queue.csv  each merge is recorded as a ruled pair

The tie correction in inputs/team_corrections.csv that names Kuba Grabarczyk is
edited by hand in the same change, so the name it matches is the survivor's.

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks; checking out the four files is the
rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v111_merge_wolff_grabarczyk_dimitrov.py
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
NOTE = "another spelling of the same player; ruled one person on evidence beyond the name"


@dataclass(frozen=True)
class Merge:
    survivor_pid: str
    canon: str
    lock_canon: str  # the survivor's name in the persons registry
    doomed_pid: str
    doomed_canon: str
    reason: str


WOLFF = ("a03090dc-7534-5454-aab3-f3a074f67d33", "Andreas Wolff", "Andreas Wolff")
MERGES = (
    Merge(*WOLFF, "44bf8cf1-e37a-521e-a71d-fa10165e1157", "Andy Wolff",
          "One person: Andy plays doubles with Henning Goetzke and Max Gerhardt, both partners of Andreas "
          "between 2001 and 2005, and the names never share a contest."),
    Merge(*WOLFF, "714f736c-1a9b-5ec2-ac2d-a5d54cc36f3c", "Andi Wolff",
          "One person: Andi plays doubles with Uli Haase, Eurik Lindner, Lisa Uebele, Sophie Andrey and "
          "Darwins Mora, all partners of Andreas, and the names never share a contest."),
    Merge("3568ce18-bf1b-55b6-aefd-61f65f55b08c", "Jakub Grabarczyk", "Jakub Grabarczyk",
          "57a9abcc-055d-5f63-9765-0ebb8f405fef", "Kuba Grabarczyk",
          "One person: Kuba is the Polish short form of Jakub, the legacy account of Jakub is named quba, both play "
          "doubles with Damian Gielnicki, Pawel Rozek and Marcin Czech, and the names never share a contest."),
    Merge("665be9bc-511c-58b2-9ae5-e1565cdcaf37", "Nikolai Dimitrov", "Nikolai Dimitrov",
          "1be28575-1f62-5fd3-9083-e577f288d388", "Nikolay Dimitrov",
          "One person: two spellings of one Bulgarian name, both partner of Teodora Angelova (2019 and 2020), "
          "and they never share a contest."),
)
DOOMED = {m.doomed_pid: m for m in MERGES}
BY_NAME = {m.doomed_canon: m for m in MERGES}
PLAYER_ROWS, TEAM_ROWS = 26, 34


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
        if s["person_canon"] != m.lock_canon or d["person_canon"] != m.doomed_canon:
            raise AssertionError(f"persons truth: unexpected names {s['person_canon']!r}, {d['person_canon']!r}")
        if d["legacyid"].strip() or d["exclusion_reason"].strip():
            raise AssertionError(f"{m.doomed_canon} carries an account link or an exclusion")
        s["player_ids_seen"] = DELIM.join(sorted(_pipe(s["player_ids_seen"]) | _pipe(d["player_ids_seen"])))
        s["player_names_seen"] = DELIM.join(sorted(_pipe(s["player_names_seen"]) | _pipe(d["player_names_seen"])))
        s["aliases_presentable"] = DELIM.join(sorted(
            _pipe(s["aliases_presentable"]) | _pipe(d["aliases_presentable"]) | {m.doomed_canon}))
        lines[at[m.survivor_pid]] = _emit(s, header)
    gone = {at[pid] for pid in DOOMED}
    return "\n".join(line for i, line in enumerate(lines) if i not in gone)


def move_placements() -> str:
    header, lines = _load(PBP)
    players = teams = 0
    for i, line in enumerate(lines[1:], 1):
        if not any(n in line for n in BY_NAME) and not any(pid in line for pid in DOOMED):
            continue
        r = _row(header, line)
        if r["competitor_type"] == "player":
            m = BY_NAME.get(r["person_canon"])
            if m is None or r["person_id"] not in ("", m.doomed_pid):
                raise AssertionError(f"placements: unexpected player row: {line[:120]}")
            r.update(person_id=m.survivor_pid, person_canon=m.lock_canon, person_unresolved="")
            players += 1
        else:
            parts = r["team_person_key"].split("|")
            if r["person_id"] or sum(p in DOOMED for p in parts) != 1:
                raise AssertionError(f"placements: unexpected team row: {line[:120]}")
            r["team_person_key"] = "|".join(DOOMED[p].survivor_pid if p in DOOMED else p for p in parts)
            teams += 1
        lines[i] = _emit(r, header)
    if (players, teams) != (PLAYER_ROWS, TEAM_ROWS):
        raise AssertionError(f"placements: {players} player and {teams} team rows, expected {PLAYER_ROWS} and {TEAM_ROWS}")
    return "\n".join(lines)


def follow_and_add_aliases() -> str:
    header, lines = _load(ALIASES)
    body, resolves = [lines[0]], {}
    for line in lines[1:]:
        if not line:
            continue
        r = _row(header, line)
        if r["person_id"] in DOOMED:
            m = DOOMED[r["person_id"]]
            r.update(person_id=m.survivor_pid, person_canon=m.canon)
            line = _emit(r, header)
        resolves.setdefault(normalize_name(r["alias"]), r["person_id"])
        body.append(line)
    for m in MERGES:
        owner = resolves.get(normalize_name(m.doomed_canon))
        if owner == m.survivor_pid:
            continue
        if owner is not None:
            raise AssertionError(f"alias {m.doomed_canon!r} already resolves to {owner}")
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
        raise AssertionError(f"{DISPLAY.name} names a merged record")
    pending = {PT: merge_persons_truth(), PBP: move_placements(),
               ALIASES: follow_and_add_aliases(), REGISTER: add_register_rows()}
    for path in (PT, PBP, ALIASES):
        if any(pid in pending[path] for pid in DOOMED):
            raise AssertionError(f"{path.name} would still name a merged record")
    for path, text in pending.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"{path.relative_to(ROOT)}: written")


if __name__ == "__main__":
    main()
