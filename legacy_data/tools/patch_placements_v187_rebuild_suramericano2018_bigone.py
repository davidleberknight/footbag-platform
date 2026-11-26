#!/usr/bin/env python3
"""
patch_placements_v187_rebuild_suramericano2018_bigone.py

Rebuilds Open Doubles at the 2018 Suramericano de Footbag Net y Freestyle (event
1527557123) and restores the Big One contest beside it, from the page's results.

The page lists "OPEN DOBLES" with three teams of two, then "Big One" with three
players. The lock had not read the second heading, so it filed the Big One list
under Open Doubles (7 rows: the winning pair split into two players beside the
Big One winner, and each later team sharing its place with a Big One player).
Open Doubles now holds its three teams and Big One its three players.

The teams are named as the lock knows their players: "JUAN PALACIOS" is Juan
Bernardo Palacios Lemos, "GIANNI ALMANZA" Gianni Almanza Amaya, "YEISON ALZATE"
Yeison Alzate Marulanda.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v187_rebuild_suramericano2018_bigone.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, Team, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open Doubles", "net", "complete", (
        Team(1, ("Carlos Ramirez", "Juan Bernardo Palacios Lemos")),
        Team(2, ("Sebastian Ceballos", "Anibal Montes")),
        Team(3, ("Gianni Almanza Amaya", "Yeison Alzate Marulanda")),
    )),
    Division("Big One", "freestyle", "complete", (
        Player(1, "Yeison Alzate Marulanda", "b6f808c7-3271-538c-b5df-36c2781dc89d"),
        Player(2, "Carlos Ramirez", "cb047679-c1ef-5ab8-8944-999ca66d1ea3"),
        Player(3, "Sebastian Ceballos", "ef2c88aa-ab9e-58d1-b4c9-1374e77859eb"),
    )),
]

if __name__ == "__main__":
    rebuild("1527557123", "2018", {"Open Doubles": 7}, DIVISIONS)
