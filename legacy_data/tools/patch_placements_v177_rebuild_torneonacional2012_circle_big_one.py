#!/usr/bin/env python3
"""
patch_placements_v177_rebuild_torneonacional2012_circle_big_one.py

Rebuilds Open Freestyle Circle at the 1o Torneo Nacional de Footbag 2012 (event
1346948712) and restores the Big One contest beside it, from the page's results.

The page lists "Open Freestyle Circle:" with six players, Juan Bernardo Palacios
and Carlos Terraza tied 5th, then "Big one:" with five places. The lock had not
read the second heading, so it filed both lists under Open Freestyle Circle (11
rows, two players at each of places 1 to 4 and three at 5th). Each contest now
holds its own list.

Players keep the identities the lock already gave them: "Diego Alejandro
Velasquez" is the lock's Diego Velazquez and "Juan Bernardo Palacios" its Juan
Bernardo Palacios Lemos.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v177_rebuild_torneonacional2012_circle_big_one.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

VALENCIA = ("Andres Felipe Valencia", "b79a49fc-8d20-5e2c-a30e-0d638a444ac3")
CEBALLOS = ("Sebastian Ceballos", "ef2c88aa-ab9e-58d1-b4c9-1374e77859eb")
LOPEZ = ("Alex Lopez", "0d90bb3c-6c67-5057-9ac2-d85f9f94fa26")
VELAZQUEZ = ("Diego Velazquez", "4c4087a3-79f1-5d9a-bf12-ab7262d18014")
PALACIOS = ("Juan Bernardo Palacios Lemos", "3123701a-43bd-5273-8472-ba332dc67fed")
TERRAZA = ("Carlos Terraza", "40b58c8d-2350-5041-8600-e392b511e0bc")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Freestyle Circle", "freestyle", "complete", (
        Player(1, *VALENCIA),
        Player(2, *CEBALLOS),
        Player(3, *LOPEZ),
        Player(4, *VELAZQUEZ),
        Player(5, *PALACIOS),
        Player(5, *TERRAZA),
    )),
    Division("Big One", "freestyle", "complete", ranked(
        VELAZQUEZ, LOPEZ, TERRAZA, PALACIOS, CEBALLOS)),
]

if __name__ == "__main__":
    rebuild("1346948712", "2012", {"Open Freestyle Circle": 11}, DIVISIONS)
