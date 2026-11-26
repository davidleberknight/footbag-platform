#!/usr/bin/env python3
"""
patch_placements_v182_rebuild_todexon2015_big1_junior.py

Rebuilds Sick 3 and Request at Todexon 16 in 2015 (event 1415986036) and
restores the Big 1 and Junior Contest beside them, from the page's results.

The page lists "Sick 3" with three places, then "Big1" with three, and "Request"
with three, then "Junior Contest" with four. The lock had read neither later
heading, so it filed Big1 under Sick 3 (5 rows, two players a place) and the
Junior Contest under Request (7 rows, two players a place and a 4th place
Request never had). Each contest now holds its own list.

Players keep the identities the lock already gave them: "Jindra Smola" is the
lock's Jindrich Smola, "Patrik Èerný" its Patrik Cerny, and the juniors keep the
records the lock gave them.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v182_rebuild_todexon2015_big1_junior.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

SMOLA = ("Jindrich Smola", "0c1d57ac-f8a6-5c3e-a66f-eac82c8a5df4")
CERNY = ("Patrik Cerny", "700e0ec0-94b9-5de3-b9a9-8d40a3645de3")
NAWRATH = ("Andreas Nawrath", "4beb2ce2-19e8-5443-9b5b-e221febea787")
BENDA = ("Milan Benda", "0b3204c8-7e99-586e-aeb2-4186d0901fe3")
SMERDA = ("Patrik Šmerda", "954a4317-0c0d-586b-92b7-54da7bf2a06b")
MIROVSKY = ("Tomáš Mirovský", "f3e003ea-8778-53f1-b790-86efe8cbb30d")
HAJEK = ("Hugo Hájek", "8a46754a-1520-59da-974d-a7287ce000e1")
CAP = ("Mikuláš Čáp", "6f22be06-2a66-5efd-b6ed-8d92f217dbdb")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(SMOLA, CERNY, NAWRATH)),
    Division("Big 1", "freestyle", "complete", ranked(SMOLA, BENDA, CERNY)),
    Division("Request", "freestyle", "complete", ranked(BENDA, SMOLA, NAWRATH)),
    Division("Junior Contest", "freestyle", "complete", ranked(
        SMERDA, MIROVSKY, HAJEK, CAP)),
]

if __name__ == "__main__":
    rebuild("1415986036", "2015", {"Sick 3": 5, "Request": 7}, DIVISIONS)
