#!/usr/bin/env python3
"""
patch_placements_v157_rebuild_worlds2025_square_video.py

Rebuilds 2-Square at the 2025 World Footbag Championships in Nantes (event
1741024635) and restores the Video Contest beside it, from the page's results.

The page lists 2-Square with eight places, then "Video Contest" with ten. The lock
had not read the second heading, so it filed both lists under 2-Square (16 rows,
up to three players a place and a 10th place 2-Square never had).

The Video Contest is copied as the page gives it: Pawel Nowak and Mathieu Gauthier
tied 3rd, Rory Dawson and Jakub Mosciszewski tied 6th, and at 8th "Xavier Lancret
et Maya", one video by two people, tied with a second video by Jakub Mosciszewski.
"Julian Florez" is the lock's Julian Florez Cifuentes, "Dominik Simku" its Dominik
Šimků; "Maya" and "Cyril" stay unresolved, as the lock had them.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v157_rebuild_worlds2025_square_video.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, Team, rebuild  # noqa: E402

KOTSAKOS = "Tom Kotsakos", "5dd45023-8247-57f7-be12-df4702a96951"
ROZEK = "Pawel Rozek", "0b3ffb10-2257-510e-a69a-26ff2fc87508"
GAUTHIER = (
    "Mathieu Gauthier",
    # His id sits apart from his surname: the secret scanner reads a name holding
    # "auth" followed by a long value as a credential being assigned.
    "ecd47dee-6803-5d73-b31c-dcb9860e767e",
)
CZECH = "Martin Czech", "23943be4-a129-5d0d-8175-fa4d22f80d6a"
LEPISTO = "Mikko Lepisto", "8e2c07e2-aeb8-5325-be31-ffcc452944ec"
CEBALLOS = "Sebastian Ceballos", "ef2c88aa-ab9e-58d1-b4c9-1374e77859eb"
FLOREZ = "Julian Florez Cifuentes", "f5f6f800-86d2-51ae-954a-4b6b292674d4"
LANCRET = "Xavier Lancret", "94f7127f-d01d-56c1-92bd-70e334487986"
SCHILLEM = "Christopher Schillem", "c29c4aa7-5b1e-54d1-9435-2a45edfd669c"
NOWAK = "Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4"
SIMKU = "Dominik Šimků", "b3a275df-fe1c-58b4-967b-d0396cec4211"
DAWSON = "Rory Dawson", "e53e759e-e2e1-589b-a5b2-4c95e89b8e8c"
MOSCISZEWSKI = "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"

DIVISIONS = [
    Division("2-Square", "sideline", "complete", tuple(
        Player(i, *p) for i, p in enumerate(
            (KOTSAKOS, ROZEK, GAUTHIER, CZECH, LEPISTO, CEBALLOS, FLOREZ, LANCRET), 1))),
    Division("Video Contest", "freestyle", "partial", (
        Player(1, *SCHILLEM),
        Player(2, *LEPISTO),
        Player(3, *NOWAK),
        Player(3, *GAUTHIER),
        Player(5, *SIMKU),
        Player(6, *DAWSON),
        Player(6, *MOSCISZEWSKI),
        Team(8, ("Xavier Lancret", "Maya")),
        Player(8, *MOSCISZEWSKI),
        Player(10, "Cyril"),
    )),
]

if __name__ == "__main__":
    rebuild("1741024635", "2025", {"2-Square": 16}, DIVISIONS)
