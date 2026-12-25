#!/usr/bin/env python3
"""
patch_pt_v114_merge_fifteen_surname_first_records.py

Merges fifteen person records that hold a player's name surname first into the
players they are.

Some event pages print names surname first, and each such spelling became a second
person. A similar name is not enough on its own: four of the fifteen play doubles
with the same partner as the player, and the others are shown by how the page prints names
and by spellings already verified. The reason for each is in MERGES. No two names
share a contest, and no merged record has an account.

Operations:
  Persons_Truth_Final.csv       each survivor absorbs the other name as an alias; the
                                merged rows are deleted
  Placements_ByPerson.csv       every row naming a merged record carries the
                                survivor's id; a team row and the norm column keep the
                                names as printed
  person_aliases.csv            alias rows follow the survivor, and each name keeps or
                                gains a verified row
  identity_review_queue.csv     each merge is recorded as a ruled pair with its evidence
  person_country_overrides.csv  the merged Prikhosko row is deleted; the survivor's own
                                record already says Russia

Edited by hand in the same change: the two canonical result files, where three
survivors' years widen to take in the results they gain.

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks; checking out the five files is the
rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v114_merge_fifteen_surname_first_records.py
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
COUNTRY = ROOT / "inputs" / "person_country_overrides.csv"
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


MERGES = (
    Merge("8148fc37-49be-528a-9c17-5461bb17e7f0", "Piotr Abramowicz", "Piotr Abramowicz",
          "e86a1f8c-d705-5f4e-9f9e-ec85f0e07509", "Abrahmovicz Piotr",
          "One person: both names play doubles with Damian Budzik, and the 2004 Euro Championships page prints many names surname first. "
          "The names never share a contest."),
    Merge("24fb402d-fa5a-53c4-9d1a-e2c4667ccd4d", "Evgeni Shiryaev", "Evgeni Shiryaev",
          "0a532382-ac0a-582e-903d-9a00c1499cca", "Shiriaev Evgeniy",
          "One person: both names play doubles with Alexander Smirnov, and the 2009 Frisbee Fest page prints many names surname first. "
          "The names never share a contest."),
    Merge("ddde2829-943a-5c04-8e95-ac2f34305b13", "Mikko Inkinen", "Mikko Inkinen",
          "e6ade89a-d527-5d6e-bd47-057487a8b2d6", "Inkinen Miko",
          "One person: both names play doubles with Jaakko Inkinen, whom the 2001 Euro Championships page also prints surname first. "
          "The names never share a contest."),
    Merge("267a2b93-5e5f-5298-9712-a30b4177a6ac", "Jhon Orace Valera", "Jhon Orace Valera",
          "5ee8d6a7-309d-5dec-aa80-5f051fc4fe72", "Orace Jhon",
          "One person: both names play doubles with Franklin Maduro, whom the 2015 Perpetual Flame Challenge page also prints surname first. "
          "The names never share a contest."),
    Merge("6abcb214-a4fa-5f53-942c-2a603a68bb0c", "Alexander Skocki", "Alexander Skocki",
          "439c6a58-6d99-58fb-94ea-de9857583794", "Skocki Aleksander",
          "One person: the 2007 Polish Footbagmania page prints several names surname first, his partner Viktor Kirchner included. "
          "The names never share a contest."),
    Merge("e2a90d21-3f84-5e96-b568-8750b69ca493", "Ali Djastranj", "Ali Djastranj",
          "baac615b-2db0-55a0-af2f-664109661d98", "Dastrandj Ali",
          "One person: the 2004 Euro Championships page prints many names surname first, and Ali Dastrandj is already a verified spelling of the player. "
          "The names never share a contest."),
    Merge("1cf1eda3-ba6d-5074-aaa7-85e6c5bb6567", "Jule Böhm", "Jule Böhm",
          "968503ff-4e51-5a66-beb0-05f6ccff4587", "Boehm Jule",
          "One person: the 2004 Euro Championships page prints many names surname first, and Jule Boehm is already a verified spelling of the player. "
          "The names never share a contest."),
    Merge("7615cbad-eda1-5a2a-bff6-f63e883433e9", "Rico Böhme", "Rico Böhme",
          "3f12bec8-1846-5146-893e-8593419d618f", "Boehme Rico",
          "One person: the 2004 Euro Championships page prints many names surname first, and Rico Boehme is already a verified spelling of the player. "
          "The names never share a contest."),
    Merge("21e3e2db-cc50-541f-9ce9-928da111bb6a", "Malgorzata Oledzka", "Malgorzata Oledzka",
          "f6e603d5-52c9-5aa8-aee3-3a5120cbdb14", "Olędzka Gosia",
          "One person: the 2008 Polish Championships page prints other names of this contest surname first, and Gosia is the Polish short form of Malgorzata. "
          "The names never share a contest."),
    Merge("d31ec18e-4fa1-5538-8eac-b7d5fcab24c6", "Hannia Mickiewicz", "Hannia Mickiewicz",
          "d9173a63-b38b-593a-b534-9b1a3291b6fe", "Mickiewicz Hanna",
          "One person: the 2004 Euro Championships page prints many names surname first, and Hanna Mickiewicz is already a verified spelling of the player. "
          "The names never share a contest."),
    Merge("56ecef47-5ea7-5d81-8de8-3efb1e66c81b", "Wojciech Ignaczak", "Wojciech Ignaczak",
          "17e97371-06f2-5d3e-9434-f80f4d6bc9c8", "Ignaczak Woicieck",
          "One person: the 2004 Euro Championships page prints many names surname first, and the first name is Wojciech misspelled. "
          "The names never share a contest."),
    Merge("3058e63d-f79f-58de-a433-2732a7caca12", "Kacper Kudyniuk", "Kacper Kudyniuk",
          "1a9cd549-92f8-5a48-a5e5-f1e808879667", "Kutyniuk Kacper",
          "One person: the 2007 Polish Footbagmania page prints several names surname first, and the player placed in intermediate freestyle in Poland a year earlier. "
          "The names never share a contest."),
    Merge("dc6d3de3-319d-547b-b9b1-c8229ee59588", "Nikita Kobets", "Nikita Kobets",
          "59f616c3-2b63-5aa1-a64a-cd022c67c562", "Kobec Nikita",
          "One person: the 2009 Frisbee Fest page prints many names surname first, and both names are net players there and at the 2013 Euro Championships in Moscow. "
          "The names never share a contest."),
    Merge("4e02fcd5-e3dd-540d-aa12-776f79332aa7", "Oxana Prikhodko", "Oxana Prikhodko",
          "beed13f8-2a6d-580b-beff-448a8a792a0e", "Prikhosko Oxana",
          "One person: the 2004 Euro Championships page prints many names surname first, as does the 2009 Frisbee Fest page, and Oxana Prihodko is already a verified spelling of the player. "
          "The names never share a contest."),
    Merge("1967548f-4126-53f1-94c4-50d766d54878", "Laurenz Prokopp", "Laurenz Prokopp",
          "a50d8966-7d12-51d9-b9f7-95eb38ad235c", "Prokop Laurenz",
          "One person: the name is the same with the surname first, at the 2007 Austrian Championships, and the player competed in Austria from 2007. "
          "The names never share a contest."),
)
DOOMED = {m.doomed_pid: m for m in MERGES}
BY_NAME = {m.doomed_canon: m for m in MERGES}
PLAYER_ROWS, TEAM_ROWS, PRINTED_ONLY = 14, 7, 0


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
    players = teams = printed_only = 0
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
            if not any(p in DOOMED for p in parts):
                printed_only += 1
                continue
            if r["person_id"] or sum(p in DOOMED for p in parts) != 1:
                raise AssertionError(f"placements: unexpected team row: {line[:120]}")
            r["team_person_key"] = "|".join(DOOMED[p].survivor_pid if p in DOOMED else p for p in parts)
            teams += 1
        lines[i] = _emit(r, header)
    if (players, teams, printed_only) != (PLAYER_ROWS, TEAM_ROWS, PRINTED_ONLY):
        raise AssertionError(f"placements: {players} player, {teams} team and {printed_only} printed-only rows, "
                             f"expected {PLAYER_ROWS}, {TEAM_ROWS} and {PRINTED_ONLY}")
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


def drop_country_rows() -> str:
    header, lines = _load(COUNTRY)
    gone = [_row(header, line) for line in lines[1:] if line.split(",", 1)[0] in DOOMED]
    if [(r["person_name"], r["country"]) for r in gone] != [("Prikhosko Oxana", "Russia")]:
        raise AssertionError(f"country overrides: unexpected rows for merged records: {gone}")
    return "\n".join(line for line in lines if line.split(",", 1)[0] not in DOOMED)


def main() -> None:
    for p in (PT, PBP, DISPLAY, ALIASES, REGISTER, COUNTRY):
        if not p.exists():
            print(f"ERROR: {p} not found; it is committed, restore it from git", file=sys.stderr)
            sys.exit(1)
    if any(pid in DISPLAY.read_text(encoding="utf-8") for pid in DOOMED):
        raise AssertionError(f"{DISPLAY.name} names a merged record")
    pending = {PT: merge_persons_truth(), PBP: move_placements(),
               ALIASES: follow_and_add_aliases(), REGISTER: add_register_rows(),
               COUNTRY: drop_country_rows()}
    for path in (PT, PBP, ALIASES, COUNTRY):
        if any(pid in pending[path] for pid in DOOMED):
            raise AssertionError(f"{path.name} would still name a merged record")
    for path, text in pending.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"{path.relative_to(ROOT)}: written")


if __name__ == "__main__":
    main()
