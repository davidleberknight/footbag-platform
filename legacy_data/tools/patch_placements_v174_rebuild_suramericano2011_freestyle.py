#!/usr/bin/env python3
"""
patch_placements_v174_rebuild_suramericano2011_freestyle.py

Rebuilds the freestyle results of the 5to Campeonato Suramericano de Footbag 2011
(event 1314323534) from the page's results: Big One, Shred 30, and the Circulo
and Rutina 1:30 contests beside them.

Under "Footbag Freestyle. Results:" the page lists "Big One:", "Sick Three:",
"Shred 30:", "Circulo:" and "Rutina 1:30:", three places each. The lock had taken
the section line for a contest, so the Big One list sat under "Footbag Freestyle."
with a fourth row, a player named "Big One" made from the heading; and it had read
neither "Circulo:" nor "Rutina 1:30:", so it filed both under Shred 30 (five rows,
two players at 1st and 2nd). Big One, Shred 30, Circulo and Rutina 1:30 now each
hold their own list; Sick Three was already right and is left as it is.

Players keep the identities the lock already gave them: "Antonio Linero" is the
lock's Antonio Linero Castro.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v174_rebuild_suramericano2011_freestyle.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

LINERO = ("Antonio Linero Castro", "da631353-0d65-5a29-9572-37f115385c15")
CEBALLOS = ("Sebastian Ceballos", "ef2c88aa-ab9e-58d1-b4c9-1374e77859eb")
PEREZ = ("Alberto Perez", "c2637d75-15a7-5f34-b78a-16264db593c0")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Big One", "freestyle", "complete", ranked(LINERO, CEBALLOS, PEREZ)),
    Division("Shred 30", "freestyle", "complete", ranked(CEBALLOS, PEREZ, LINERO)),
    Division("Circulo", "freestyle", "complete", ranked(CEBALLOS, PEREZ, LINERO)),
    Division("Rutina 1:30", "freestyle", "complete", ranked(PEREZ, CEBALLOS, LINERO)),
]

if __name__ == "__main__":
    rebuild("1314323534", "2011", {"Footbag Freestyle.": 4, "Shred 30": 5}, DIVISIONS)
