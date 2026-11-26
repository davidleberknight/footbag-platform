#!/usr/bin/env python3
"""
patch_placements_v176_rebuild_germanopen2012_request_big_one.py

Rebuilds Request at the German Footbag Open 2012 in Dresden (event 1337617980)
and restores the Big One contest beside it, from the page's results.

The page lists "Request" with nine places, then "Big One" with six. The lock had
not read the second heading, so it filed both lists under Request (13 rows, two
players at each of places 2 to 4 and at 6th). Each contest now holds its own list.

Players keep the identities the lock already gave them.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v176_rebuild_germanopen2012_request_big_one.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

SCHILLEM = ("Christopher Schillem", "c29c4aa7-5b1e-54d1-9435-2a45edfd669c")
WAGNER = ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87")
SIEGERT = ("Stefan Siegert", "78d0c91f-b1ec-572e-855b-a7d3f706f8b7")
RUEHR = ("Rene Ruehr", "9585ffd8-cc96-528e-ba4a-4211da8cef00")
SCHMIDT = ("Matthias Lino Schmidt", "f52e0fe8-4eff-5532-9af4-14124f1e92ee")
NAWRATH = ("Andreas Nawrath", "4beb2ce2-19e8-5443-9b5b-e221febea787")
BREKLE = ("Jan Brekle", "49ad435e-3398-59da-985c-65ce0612bdd3")
SCHROEDER = ("Jendrik Schroeder", "7a3f85f4-98aa-59ca-ad5c-14e8febed0a3")
ALEXANDER = ("Christoph Alexander", "b6e28eb4-9de6-52a6-bde7-4ffaaa488933")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Request", "freestyle", "complete", ranked(
        SCHILLEM, WAGNER, SIEGERT, RUEHR, SCHMIDT, NAWRATH, BREKLE, SCHROEDER, ALEXANDER)),
    Division("Big One", "freestyle", "complete", ranked(
        SCHILLEM, RUEHR, WAGNER, SIEGERT, SCHMIDT, BREKLE)),
]

if __name__ == "__main__":
    rebuild("1337617980", "2012", {"Request": 13}, DIVISIONS)
