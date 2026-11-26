#!/usr/bin/env python3
"""
patch_placements_v166_rebuild_zocha2007_circle_square.py

Rebuilds the Circle Contest at Zocha Jam 2007 (event 1195773772) and restores
the Most Rippin Run and 4 Square contests beside it, from the page's results.

The page lists "Most Rippin Run" with three places after Open Sick3, then
"Circle Contest" with three and "4 Square" with three. The lock had dropped the
Most Rippin Run list and had not read the 4 Square heading, so it filed that
list under the Circle Contest (six rows, two players a place). Players keep the
identities the lock gave them ("Arek Dudziński" is the lock's Arek Dudzinski).

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v166_rebuild_zocha2007_circle_square.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

GIELNICKI = ("Damian Gielnicki", "ac1268dc-a961-568f-860e-63e9ea815c01")
DUDZINSKI = ("Arek Dudzinski", "c8b304b5-9268-54ef-8e11-3a1b8d2252d8")
BUJKO = ("Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Most Rippin Run", "freestyle", "complete", ranked(
        GIELNICKI, DUDZINSKI, BUJKO)),
    Division("Circle Contest", "freestyle", "complete", ranked(
        GIELNICKI, BUJKO, ("Yves Kreil", "b274fbcc-9283-5e2e-9c68-704f3212796e"))),
    Division("4 Square", "sideline", "complete", ranked(
        ("Szymon Kalwak", "4ae1304e-960b-554f-8ce7-c59e0d7607b2"),
        ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87"),
        ("Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"))),
]

if __name__ == "__main__":
    rebuild("1195773772", "2007", {"Circle Contest": 6}, DIVISIONS)
