#!/usr/bin/env python3
"""
patch_placements_v173_rebuild_prague2010_circle_square_golf.py

Rebuilds Intermediate Circle Contest and Footbag Golf at WSF Mistrzostwa Pragi w
Grze w Zoske 2010 (event 1267199851) and restores the 2-Square and Most Rippin'
Run contests beside them, from the page's results.

The page lists "Intermediate Circle Contest:" with three places, then "2square:"
with three; and "Footbag Golf:" with three, then "Most Rippin' Run:" with three.
The lock had read neither "2square:" nor "Most Rippin' Run:", so it filed each
second list under the contest above it (six rows and five, two players at each
place). Each contest now holds its own list.

Players keep the identities the lock already gave them. "Przemek Pietrzycki" is
the lock's Przemysław Pietrzycki.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v173_rebuild_prague2010_circle_square_golf.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DUDZINSKI = ("Arkadiusz Dudzinski", "6513b145-8a4a-556a-a04f-981d95db2d70")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Intermediate Circle Contest", "freestyle", "complete", ranked(
        ("Pawel Scierski", "ac0d2fdd-9032-5edc-9023-e8d611dfc8c6"),
        ("Radek Grabarczyk", "b1ab7991-63b9-581c-84cf-990a73c876c4"),
        ("Piotrek Krawczyk", "b00d61cb-fb0e-586e-8297-38e8dfdf3049"))),
    Division("2-Square", "sideline", "complete", ranked(
        ("Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"),
        ("Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"),
        ("Kamil Wysocki", "565a1720-a819-5c05-b44e-0a53c2027237"))),
    Division("Footbag Golf", "golf", "complete", ranked(
        DUDZINSKI,
        ("Przemysław Pietrzycki", "8a15006e-bc85-5621-bbe6-66090397b7d2"),
        ("Michal Klimczak", "b980fe51-dd4b-54fd-bb60-21cbb482f674"))),
    Division("Most Rippin' Run", "freestyle", "complete", ranked(
        DUDZINSKI,
        ("Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01"),
        ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"))),
]

if __name__ == "__main__":
    rebuild("1267199851", "2010", {"Intermediate Circle Contest": 6, "Footbag Golf": 5},
            DIVISIONS)
