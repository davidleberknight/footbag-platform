#!/usr/bin/env python3
"""
patch_placements_v171_rebuild_defrance2008_sick3_big1.py

Rebuilds Sick 3 at the 10e Open de France de Footbag 2008 (event 1222687523) and
restores the Big 1 contest beside it, from the page's results.

The page lists "Sick 3" with seven places, then "Big 1" with eight. The lock had
not read the second heading, so Sick 3 held the Big 1 list in place of its own
(eight rows, the 6th a team row made of Jan Dexter Struz's trick text), and the
real Sick 3 list was lost. Each contest now holds its own list.

Players keep the identities the lock gives them elsewhere at this event: "Andreas
Grandi Peier" is the lock's Andreas Peier, "Jeremy Jayjoo Masselis" its Jeremy
Masselis, "David Hostetter" its David Hofstetter and "Christoph Larndorfer" its
Christopher Larndorfer.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v171_rebuild_defrance2008_sick3_big1.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

WEBER = ("Jan Honza Weber", "4451a36c-41ca-55ab-87f3-d364b6f485ee")
BENDA = ("Milan Benda", "0b3204c8-7e99-586e-aeb2-4186d0901fe3")
MASSELIS = ("Jeremy Masselis", "1f864e5e-28bc-5370-8f30-49bc3c65c64c")
PEIER = ("Andreas Peier", "1df65a5e-fdb5-5385-a31e-4ac28b916b28")
WAGNER = ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87")
STRUZ = ("Jan Dexter Struz", "256b88e4-da63-5d81-9d58-b25baaed9823")
TRENNER = ("Alexander Trenner", "24ffb4bb-a58e-54d8-b0d9-06b989c794cd")
HOFSTETTER = ("David Hofstetter", "6879d4b4-d8d3-5cb2-8e9e-65a82d3167e8")
ROMITI = ("Julien Guil Romiti", "96973e82-353d-5d53-8275-63fddaaa3bb9")
LARNDORFER = ("Christopher Larndorfer", "394a211f-8a34-5966-9187-defb845177d3")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Sick 3", "freestyle", "complete", ranked(
        WEBER, PEIER, HOFSTETTER, TRENNER, STRUZ, ROMITI, LARNDORFER)),
    Division("Big 1", "freestyle", "complete", ranked(
        WEBER, BENDA, MASSELIS, PEIER, WAGNER, STRUZ, TRENNER, HOFSTETTER)),
]

if __name__ == "__main__":
    rebuild("1222687523", "2008", {"Sick 3": 8}, DIVISIONS)
