#!/usr/bin/env python3
"""
patch_pt_v106_merge_tomas_danek.py

Repair and merge the Daněk records as one person, Tomáš Daněk, as the maintainer
ruled, and record the ruling.

The legacy footbag.org pages stored Czech text in the Central European encoding
(ISO-8859-2) and it was read as Western, so "ě" arrived as "ì". The same Czech
intermediate freestyler appears under two records: "Tomás Danìk" (1st in
Intermediate Freestyle, Todexon 10, Prague 2009) and "Tomas Danek", a placeholder
record an earlier patch made for an unmatched name, whose only result is 13th in
Intermediate Singles Freestyle at the 2008 Worlds in Prague through a tie
correction. The records never share a contest. The sources write the first name
"Tomás" and "Tomas"; the maintainer ruled the Czech spelling Tomáš, as for Tomáš
Konečný.

Record 50aba2b3 survives, renamed Tomáš Daněk; the other folds into it.
"Tomás Danìk" and "Tomas Danek" stay as searchable aliases. The other Danek
records (Michal and Michael) are separate people and are not touched.

Operations:
  Persons_Truth_Final.csv       the survivor takes the restored name and absorbs
                                the doomed row's spellings; the doomed row is
                                deleted
  Placements_ByPerson.csv       the survivor's one row takes the new name; the
                                doomed record has no placement rows
  Person_Display_Names_v1.csv   any row naming a doomed id follows the survivor
  person_aliases.csv            the damaged and folded spellings gain rows to the
                                survivor where they do not already resolve to it
  identity_review_queue.csv     the merge is recorded as a ruled pair

The tie correction in inputs/team_corrections.csv that names "Tomas Danek" is
edited by hand in the same change, so the name it matches is the survivor's.

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks rather than compounding the edit;
checking out the five files is the rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v106_merge_tomas_danek.py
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
DAMAGED_NOTE = "mojibake: ISO-8859-2 read as Western, ì for ě"
PENDING: dict[Path, str] = {}

SURVIVOR = "50aba2b3-09fe-5539-aee9-5c409a0e9dd7"
SURVIVOR_OLD = "Tomás Danìk"
CANON = "Tomáš Daněk"
SURVIVOR_ROWS = 1


@dataclass
class Merge:
    survivor_pid: str
    canon: str
    doomed_pid: str
    doomed_canon: str
    player_rows: int
    team_rows: int
    reason: str


REASON = ("One person: both are intermediate freestylers in Prague in consecutive years "
          "(2008 and 2009), and the records never share a contest.")
MERGES: list[Merge] = [
    Merge(SURVIVOR, CANON, "58ed9b56-aaf0-5041-9fb9-6b05cce3b0fa", "Tomas Danek", 0, 0,
          "Tomas Danek is Tomáš Daněk without its accents; the record is a placeholder whose "
          "only result comes through a tie correction. " + REASON),
]
EXTRA_ALIASES: list[str] = []
EXPECTED_DOOMED = 1
DOOMED_TO = {m.doomed_pid: m for m in MERGES}


def _emit(row: list[str]) -> str:
    buf = io.StringIO()
    csv.writer(buf, lineterminator="").writerow(row)
    return buf.getvalue()


def _pipe(value: str) -> list[str]:
    return [p.strip() for p in (value or "").split("|") if p.strip()]


def _lines(path: Path) -> list[str]:
    raw = path.read_bytes().decode("utf-8")
    if "\r\n" in raw:
        raise AssertionError(f"{path.name}: expected LF line endings")
    return raw.split("\n")


def _row(header: list[str], line: str) -> dict[str, str]:
    return dict(zip(header, next(csv.reader([line]))))


def merge_persons_truth() -> None:
    lines = _lines(PT)
    header = next(csv.reader([lines[0]]))
    by_pid = {}
    for line in lines[1:]:
        if line:
            r = _row(header, line)
            by_pid[r["effective_person_id"]] = r
    s = by_pid.get(SURVIVOR)
    if s is None or s["person_canon"] != SURVIVOR_OLD or s["person_canon_clean"] != SURVIVOR_OLD:
        raise AssertionError(f"survivor {SURVIVOR}: expected {SURVIVOR_OLD!r} (already patched?)")
    s["person_canon"] = CANON
    s["person_canon_clean"] = CANON
    s["last_token"] = CANON.split()[-1].lower()
    presentable = set(_pipe(s["aliases_presentable"])) | {SURVIVOR_OLD}
    ids = set(_pipe(s["player_ids_seen"]))
    names = set(_pipe(s["player_names_seen"]))
    for m in MERGES:
        d = by_pid.get(m.doomed_pid)
        if d is None:
            raise AssertionError(f"doomed {m.doomed_pid} ({m.doomed_canon}) missing (already merged?)")
        if d["person_canon"] != m.doomed_canon:
            raise AssertionError(f"doomed {m.doomed_pid}: expected {m.doomed_canon!r}, got {d['person_canon']!r}")
        if d["legacyid"].strip():
            raise AssertionError(f"doomed {m.doomed_canon} carries a legacy account link")
        if d["exclusion_reason"].strip():
            raise AssertionError(f"doomed {m.doomed_canon} carries an exclusion")
        ids |= set(_pipe(d["player_ids_seen"])) - {m.doomed_pid}
        names |= set(_pipe(d["player_names_seen"])) | {m.doomed_canon}
        presentable |= set(_pipe(d["aliases_presentable"])) | {m.doomed_canon}
    presentable.discard(CANON)
    s["player_ids_seen"] = DELIM.join(sorted(ids))
    s["player_names_seen"] = DELIM.join(sorted(names))
    s["aliases_presentable"] = DELIM.join(sorted(presentable))
    out, dropped = [lines[0]], 0
    for line in lines[1:]:
        if not line:
            out.append(line)
            continue
        pid = line.split(",", 1)[0]
        if pid in DOOMED_TO:
            dropped += 1
            continue
        if pid == SURVIVOR:
            out.append(_emit([s[h] for h in header]))
            continue
        out.append(line)
    if dropped != EXPECTED_DOOMED:
        raise AssertionError(f"persons truth: deleted {dropped} rows, expected {EXPECTED_DOOMED}")
    PENDING[PT] = "\n".join(out)
    print(f"{PT.relative_to(ROOT)}: survivor renamed and updated, {dropped} rows deleted")


def remap_placements() -> None:
    lines = _lines(PBP)
    header = next(csv.reader([lines[0]]))
    out = [lines[0]]
    moved = {pid: [0, 0] for pid in DOOMED_TO}
    own = 0
    for line in lines[1:]:
        hit = [pid for pid in DOOMED_TO if pid in line]
        if SURVIVOR not in line and not hit:
            out.append(line)
            continue
        r = _row(header, line)
        if r["person_id"] == SURVIVOR:
            if r["person_canon"] != SURVIVOR_OLD:
                raise AssertionError(f"survivor placement: expected {SURVIVOR_OLD!r}, got {r['person_canon']!r}")
            r["person_canon"] = CANON
            r["norm"] = CANON.lower()
            own += 1
        elif SURVIVOR in line and SURVIVOR not in r["team_person_key"]:
            raise AssertionError(f"survivor id in an unexpected column: {line[:120]}")
        for pid in hit:
            m = DOOMED_TO[pid]
            touched = False
            if r["person_id"] == pid:
                r["person_id"] = m.survivor_pid
                r["person_canon"] = m.canon
                r["norm"] = m.canon.lower()
                moved[pid][0] += 1
                touched = True
            if pid in r["team_person_key"]:
                r["team_person_key"] = r["team_person_key"].replace(pid, m.survivor_pid)
                if not touched:
                    moved[pid][1] += 1
                touched = True
            if not touched:
                raise AssertionError(f"doomed id in an unexpected column: {line[:120]}")
        out.append(_emit([r[h] for h in header]))
    if own != SURVIVOR_ROWS:
        raise AssertionError(f"survivor placements: renamed {own}, expected {SURVIVOR_ROWS}")
    for m in MERGES:
        if tuple(moved[m.doomed_pid]) != (m.player_rows, m.team_rows):
            raise AssertionError(f"placements for {m.doomed_canon}: moved {moved[m.doomed_pid]}, "
                                 f"expected {(m.player_rows, m.team_rows)}")
    PENDING[PBP] = "\n".join(out)
    total = [sum(v[i] for v in moved.values()) for i in (0, 1)]
    print(f"{PBP.relative_to(ROOT)}: {own} survivor row(s) renamed, {total[0]} player and "
          f"{total[1]} team row(s) moved")


def follow_display_names() -> None:
    lines = _lines(DISPLAY)
    header = next(csv.reader([lines[0]]))
    out = [lines[0]]
    changed = 0
    for line in lines[1:]:
        if not any(pid in line for pid in DOOMED_TO) and SURVIVOR not in line:
            out.append(line)
            continue
        r = _row(header, line)
        pid = r["effective_person_id"]
        if pid in DOOMED_TO or pid == SURVIVOR:
            r["effective_person_id"], r["person_canon"] = SURVIVOR, CANON
        else:
            raise AssertionError(f"display names: id in an unexpected column: {line[:120]}")
        out.append(_emit([r[h] for h in header]))
        changed += 1
    PENDING[DISPLAY] = "\n".join(out)
    print(f"{DISPLAY.relative_to(ROOT)}: {changed} row(s) followed")


def follow_and_add_aliases() -> None:
    lines = _lines(ALIASES)
    header = next(csv.reader([lines[0]]))
    out = [lines[0]]
    resolves: dict[str, str] = {}
    followed = 0
    for line in lines[1:]:
        if not line:
            continue
        r = _row(header, line)
        if r["person_id"] in DOOMED_TO or r["person_id"] == SURVIVOR:
            r["person_id"], r["person_canon"] = SURVIVOR, CANON
            line = _emit([r[h] for h in header])
            followed += 1
        resolves.setdefault(normalize_name(r["alias"]), r["person_id"])
        out.append(line)
    added = 0
    # Here the survivor carries the damaged spelling and the doomed record the
    # plain-letter one.
    wanted = ([(m.doomed_canon, NOTE) for m in MERGES] + [(SURVIVOR_OLD, DAMAGED_NOTE)]
              + [(a, NOTE) for a in EXTRA_ALIASES])
    for alias, note in wanted:
        key = normalize_name(alias)
        if key == normalize_name(CANON):
            continue
        owner = resolves.get(key)
        if owner == SURVIVOR:
            continue
        if owner is not None:
            raise AssertionError(f"alias {alias!r} already resolves to {owner}, not {SURVIVOR}")
        out.append(_emit([alias, SURVIVOR, CANON, "verified", note]))
        resolves[key] = SURVIVOR
        added += 1
    out.append("")
    PENDING[ALIASES] = "\n".join(out)
    print(f"{ALIASES.relative_to(ROOT)}: {followed} alias row(s) followed, {added} added")


def add_register_rows() -> None:
    lines = _lines(REGISTER)
    header = next(csv.reader([lines[0]]))
    body = [line for line in lines if line]
    existing = {frozenset((normalize_name(_row(header, line)["alias_name"]),
                           normalize_name(_row(header, line)["canon_name"]))) for line in body[1:]}
    next_number = max(int(_row(header, line)["pair_id"].split("-")[1]) for line in body[1:]) + 1
    for m in MERGES:
        key = frozenset((normalize_name(m.doomed_canon), normalize_name(m.canon)))
        if key in existing:
            raise AssertionError(f"register already rules {m.doomed_canon!r} and {m.canon!r} (already patched?)")
        row = {h: "" for h in header}
        row.update({
            "pair_id": f"R-{next_number}",
            "alias_name": m.doomed_canon,
            "canon_name": m.canon,
            "alias_pid": m.doomed_pid,
            "canon_pid": m.survivor_pid,
            "evidence_needed": "none",
            "status": "SAME",
            "notes": m.reason + f" Merged into {m.canon}.",
        })
        body.append(_emit([row[h] for h in header]))
        existing.add(key)
        next_number += 1
    PENDING[REGISTER] = "\n".join(body) + "\n"
    print(f"{REGISTER.relative_to(ROOT)}: {len(MERGES)} ruled row(s) added")


def postconditions() -> None:
    for path, text in PENDING.items():
        if path == REGISTER:
            continue
        for pid in DOOMED_TO:
            if pid in text:
                raise AssertionError(f"{path.name} would still name doomed id {pid}")
        if path in (PT, PBP) and f",{SURVIVOR_OLD}," in text:
            raise AssertionError(f"{path.name} would still name {SURVIVOR_OLD!r} as a canon")


def main() -> None:
    for p in (PT, PBP, DISPLAY, ALIASES, REGISTER):
        if not p.exists():
            print(f"ERROR: {p} not found", file=sys.stderr)
            sys.exit(1)
    if len(DOOMED_TO) != EXPECTED_DOOMED:
        raise AssertionError(f"{len(DOOMED_TO)} doomed ids listed, expected {EXPECTED_DOOMED}")
    merge_persons_truth()
    remap_placements()
    follow_display_names()
    follow_and_add_aliases()
    add_register_rows()
    postconditions()
    for path, text in PENDING.items():
        path.write_text(text, encoding="utf-8")
    print(f"Renamed {SURVIVOR} to {CANON!r} and merged {EXPECTED_DOOMED} duplicate rows into it")


if __name__ == "__main__":
    main()
