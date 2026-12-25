#!/usr/bin/env python3
"""
patch_pt_v110_merge_ten_misspelled_players.py

Merges ten misspelled person records into the nine players they are.

A similar name is not enough on its own. For eight of the ten the misspelled name
plays doubles with the same partner as the real player, in the same years. The
other two: the 2007 Polish page prints most names surname first, and Róg Michał of
its doubles is Michal Rog of its singles; and Aerial and Ariel Santesteban are both
printed as from Austin, Texas in 2000. No two spellings share a contest, and no
misspelled record has an account.

Operations:
  Persons_Truth_Final.csv    each survivor absorbs the misspelling as an alias; the
                             misspelled rows are deleted
  Placements_ByPerson.csv    the thirteen rows naming a misspelled record carry the
                             survivor's id; a team row keeps the names as printed.
                             Two rows paired Santesteban with the home town, "Austin
                             TX", as a team and become the player alone
  person_aliases.csv         alias rows follow the survivor, and each misspelling
                             gains a verified row
  identity_review_queue.csv  each merge is recorded as a ruled pair

Each file is rewritten line by line: every other line is copied through byte for
byte. Every file is rewritten in memory and checked before any is written. A
second run stops on its pre-condition checks; checking out the four files is the
rollback.

Usage (from legacy_data/):
    .venv/bin/python tools/patch_pt_v110_merge_ten_misspelled_players.py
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


def _partner(partner: str, span: str) -> str:
    return f"One person: both spellings play doubles with {partner} ({span}) and never share a contest."


PIOTR = ("0bc42b4b-243a-5665-9861-217774d91498", "Piotr Bałtrukiewicz", "Piotr Baltrukiewicz")
MERGES = (
    Merge("7a8c8b83-9ae8-5b65-8f1f-6923058cc237", "Dorota Wojtasiuk", "Dorota Wojtasiuk",
          "b1b3fb39-e071-5813-b892-186d72e9f42b", "Dorota Wojtaszuk",
          _partner("Jakub Grabarczyk", "2008 to 2010")),
    Merge("6f7a1735-246d-508f-92df-8183c529ec5a", "Ivailo Yordanov", "Ivailo Yordanov",
          "56bf4c8b-a291-5587-91e2-b743e0b87573", "Ivaylo Yordanov",
          _partner("Dinko Dimitrov", "2013 and 2015")),
    Merge("bef7e11c-8b9c-5187-ae6e-665cba7f9825", "Jaka Stare", "Jaka Stare",
          "e54cc36f-d768-52df-a794-86faa5c24584", "Yaka Stare",
          _partner("Aleš Pelko", "2006 to 2010")),
    Merge("06f90b62-5f4a-5350-9066-047a5e66ccb1", "Jim Derricott", "Jim Derricott",
          "4e25b192-feb6-527d-96c9-a8b91e5bc654", "Dim Derricott",
          _partner("Scott Milne", "three times in 1998")),
    Merge("23f60613-fbe8-5442-9981-114fd3cf4c14", "Jussi Lahtinen", "Jussi Lahtinen",
          "79a5f495-9c00-5ef1-adf7-973883affba5", "Jussi Lathinen",
          _partner("Timo Aarnio", "2007 to 2014")),
    Merge(*PIOTR, "83e4f6e2-018c-5030-a824-5b97bdb672b6", "Piotr Bałtrukieiwcz",
          _partner("Bartosz Pachucki", "2008 and 2009") + " The 2008 Polish page spells the name right in singles."),
    Merge(*PIOTR, "a4a1e36c-db18-5f57-90ab-de6efa0cc7a1", "Biotr Baltrukiewitz",
          _partner("Wiktor Debski", "2009 and 2010")),
    Merge("392ef8ff-d969-5917-8bc5-176805ecb787", "Michal Rog", "Michal Rog",
          "254a9b38-b05d-5ad3-a7d4-1eb56ef539e7", "Róg Michał",
          "One person: the 2007 Polish page prints most names surname first, and its singles net 2nd, "
          "printed the same way, is already Michal Rog."),
    Merge("4f12fea1-3237-5a49-bc94-31fd3e10d91c", "Yassin Khateeb", "Yassin Khateeb",
          "fd5eeefe-a893-59a7-bf72-d085ab7f354d", "Jassin Khateeb",
          _partner("Thomas Foerster", "2001 to 2005")),
    Merge("63846eb8-93a6-5795-a5bb-a9538ef3f1ee", "Ariel Santesteban", "Ariel Santesteban",
          "693b7dd3-a5f9-50da-a4b3-1898bb7a069b", "Aerial Santesteban",
          "One person: two event pages of 2000 print the two spellings as from Austin, Texas, and they never share a contest."),
)
DOOMED = {m.doomed_pid: m for m in MERGES}
BY_NAME = {m.doomed_canon: m for m in MERGES}

# Team rows whose key names the misspelled player by an id no registry row holds.
# The other id in each key is the partner's.
OLD_KEYS = {
    ("1185458086", "Róg Michał / Pachucki Bartosz"): ("Róg Michał", "485c8e59-4cc1-5a32-9c00-c713de358e8e"),
    ("1421069713", "Dinko Dimitrov (Bulgaria) / Ivaylo Yordanov"):
        ("Ivaylo Yordanov", "8a3d8e05-f783-56d2-af9e-f99b3a0fde99"),
}
# Team rows whose key holds only the partner.
MISSING_KEYS = {
    ("1194517448", "Jussi Lathinen / Timo Aarnio"): "Jussi Lathinen",
    ("1194517448", "Dorota Wojtaszuk / Jakub Grabarczyk"): "Dorota Wojtaszuk",
    ("1219405634", "Piotr Bałtrukieiwcz / Bartosz Pachucki"): "Piotr Bałtrukieiwcz",
}
HOME_TOWN = {
    ("955745735", "Aeriel Santestaban / Austin TX"): "Aeriel Santestaban",
    ("955745735", "Aerial Santesteban / Austin TX"): "Aerial Santesteban",
}
EXPECTED_ROWS = 13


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
    explicit = {**OLD_KEYS, **MISSING_KEYS, **HOME_TOWN}
    names = [*BY_NAME, "Aeriel Santestaban"]
    seen, moved = set(), 0
    for i, line in enumerate(lines[1:], 1):
        if not any(n in line for n in names) and not any(pid in line for pid in DOOMED):
            continue
        r = _row(header, line)
        key = (r["event_id"], r["team_display_name"])
        if r["competitor_type"] == "player":
            m = BY_NAME.get(r["person_canon"])
            if m is None or r["person_id"] != m.doomed_pid:
                raise AssertionError(f"placements: unexpected player row: {line[:120]}")
            r.update(person_id=m.survivor_pid, person_canon=m.lock_canon)
        elif key in HOME_TOWN:
            m = BY_NAME["Aerial Santesteban"]
            if m.doomed_pid not in r["team_person_key"].split("|"):
                raise AssertionError(f"placements: the row does not name the player: {line[:120]}")
            r.update(competitor_type="player", person_id=m.survivor_pid, team_person_key="",
                     person_canon=m.lock_canon, team_display_name="", person_unresolved="",
                     norm=normalize_name(HOME_TOWN[key]))
        else:
            parts = r["team_person_key"].split("|")
            if key in OLD_KEYS:
                name, old = OLD_KEYS[key]
            elif key in MISSING_KEYS:
                name, old = MISSING_KEYS[key], None
                if len(parts) != 1:
                    raise AssertionError(f"placements: expected only the partner's id: {line[:120]}")
            else:
                hit = [pid for pid in parts if pid in DOOMED]
                if len(hit) != 1:
                    raise AssertionError(f"placements: unexpected team row: {line[:120]}")
                name, old = DOOMED[hit[0]].doomed_canon, hit[0]
            if name not in r["team_display_name"] or (old and old not in parts):
                raise AssertionError(f"placements: the row does not name {name!r}: {line[:120]}")
            new = BY_NAME[name].survivor_pid
            r["team_person_key"] = "|".join([new if p == old else p for p in parts] + ([] if old else [new]))
        if key in explicit:
            seen.add(key)
        lines[i] = _emit(r, header)
        moved += 1
    if moved != EXPECTED_ROWS or seen != set(explicit):
        raise AssertionError(f"placements: {moved} rows, expected {EXPECTED_ROWS}; missing {set(explicit) - seen}")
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
        raise AssertionError(f"{DISPLAY.name} names a misspelled record")
    pending = {PT: merge_persons_truth(), PBP: move_placements(),
               ALIASES: follow_and_add_aliases(), REGISTER: add_register_rows()}
    for path in (PT, PBP, ALIASES):
        if any(pid in pending[path] for pid in DOOMED):
            raise AssertionError(f"{path.name} would still name a misspelled record")
    for path, text in pending.items():
        path.write_bytes(text.encode("utf-8"))
        print(f"{path.relative_to(ROOT)}: written")


if __name__ == "__main__":
    main()
