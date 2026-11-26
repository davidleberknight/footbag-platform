#!/usr/bin/env python3
"""
patch_placements_v188_rebuild_torneo2018_bigone.py

Rebuilds Open Doubles at the 2o Torneo Nacional de Footbag 2018 (event
1537994275) and restores the Big One contest, from the page's results.

The page lists "RESULTADO OPEN DOBLES" with four teams of two, then the event's
name as a line of its own, then "Big One Resultados" with three places, each
player followed by the trick played. The lock had not read the Big One heading:
it filed the Big One players and the event-name line under Open Doubles (8 rows,
the pairs split into single players and two places sharing extra names), and
took the 2nd place trick "DOBLE LEG OVER" for a heading, so it filed the Big One
list under a division named Doble Leg Over. Open Doubles now holds its four
teams, and the list under Doble Leg Over becomes Big One, as the page names it.

The teams are named as the lock knows their players: "JULIAN FLOREZ" is Julian
Florez Cifuentes, "JUAN PALACIOS" Juan Bernardo Palacios Lemos, "ANTONIO LINERO"
Antonio Linero Castro.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v188_rebuild_torneo2018_bigone.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, Team, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open Doubles", "freestyle", "complete", (
        Team(1, ("Gianni Almanza Amaya", "Julian Florez Cifuentes")),
        Team(2, ("Carlos Ramirez", "Juan Bernardo Palacios Lemos")),
        Team(3, ("Alejandro Rodriguez", "Anibal Montes")),
        Team(4, ("Reinaldo Cardozo", "Antonio Linero Castro")),
    )),
    Division("Big One", "freestyle", "complete", (
        Player(1, "Antonio Linero Castro", "da631353-0d65-5a29-9572-37f115385c15"),
        Player(2, "Carlos Ramirez", "cb047679-c1ef-5ab8-8944-999ca66d1ea3"),
        Player(3, "Juan Bernardo Palacios Lemos", "3123701a-43bd-5273-8472-ba332dc67fed"),
    )),
]

if __name__ == "__main__":
    rebuild("1537994275", "2018", {"Open Doubles": 8, "Doble Leg Over": 3}, DIVISIONS)
