#!/usr/bin/env python3
"""
patch_placements_v192_rebuild_defrance2005_double_net.py

Rebuilds Open Double Net at the 7e Open de France de Footbag 2005 (event
1125936037), from the page's results.

The page gives the final and semi-final scores, then the standings, one team a
place from 1 to 16. At 13th it lists two teams tied: "13. Ex-aequo : Lisa
Amenguale + Eric Dargent" and "13. Ex-aequo : Ons Barnat + Mouss Kabbal". The
lock had read "Ex-aequo" as the first player of each, so it held "Ex-aequo /
Eric Dargent" and "Ex-aequo / Mouss Kabbal" and lost Amenguale and Barnat. The
lock now holds the first of the two teams, named in full, at 13th; the second,
Ons Barnat and Mouss Kabbal, joins it there through a TIED_TEAM row in
team_corrections.csv, the way a doubles tie is recorded. Every other team is
copied as the lock held it.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v192_rebuild_defrance2005_double_net.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Team, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open Double Net", "net", "complete", (
        Team(1, ("Florian Goetze", "Yves Archambault")),
        Team(2, ("Andreas Wolff", "Andy Ronald")),
        Team(3, ("Christian Loewe", "Hannes Daniel")),
        Team(4, ("Philipp Schäfer", "Eurik Lindner")),
        Team(5, ("Miquel Clemente", "Olivier Gonelle")),
        Team(6, ("Nicolas De Zeeuw", "David Chabannes")),
        Team(7, ("Justin Eichenlaub", "Adrian Pohl")),
        Team(8, ("Olivier Baillon", "Ludovic Lacaze")),
        Team(9, ("Fabien Riffaud", "Marc Brunet")),
        Team(10, ("Hakan Hellberg", "Magnus Hellberg")),
        Team(11, ("Arnaud Saniez", "Lino Landau")),
        Team(12, ("Lisa Uebele", "Helena Schlichting")),
        Team(13, ("Lisa Amenguale", "Eric Dargent")),
        Team(15, ("Thomas Yard", "Thorsten Schaefer")),
        Team(16, ("Grischa Tellenbach", "Vincent Rousseau")),
    )),
]

if __name__ == "__main__":
    rebuild("1125936037", "2005", {"Open Double Net": 16}, DIVISIONS)
