#!/usr/bin/env python3
"""
patch_placements_v193_rebuild_polish2016_shred30.py

Rebuilds Shred30 at the 16th Polish Footbag Championships 2016 (event
1467142686), from the page's freestyle results.

The page lists "Shred30" with seven numbered places and their scores, then a
last line with no place number: "7. Radek Turek 133,76" followed by "Jakub Worek
133,76". Worek's score equals Turek's, so the two share 7th. The lock had dropped
Worek's line and left its 2nd, "Jakub Mo¶ciszewski", unresolved.

Players keep the identities the lock gives them at this event: the 2nd is its
Jakub Mosciszewski, and "Radek Turek" stays the record the lock gives that
spelling. Jakub Worek, absent from the lock here, is the persons-truth record of
that name.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v193_rebuild_polish2016_shred30.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Shred30", "freestyle", "complete", (
        Player(1, "Arkadiusz Stanek", "8859edda-82f6-5013-97d0-1057cb8bdd3b"),
        Player(2, "Jakub Mosciszewski", "7a8314b4-2af9-584d-bd79-4af7a74d9c21"),
        Player(3, "Mariusz Wilk", "4ad82639-801d-5c4b-aae6-f07e5dfe67d2"),
        Player(4, "Marcin Bujko", "4f0fcdbc-8dfe-51fc-b92c-b3cda4dd0c00"),
        Player(5, "Pawel Nowak", "9fccb3a3-3408-518a-aacb-43d9678fcce4"),
        Player(6, "Filip Wojcik", "6d948954-90cb-5446-9a60-9d4ca0ef4734"),
        Player(7, "Radek Turek", "cd863f34-51f1-52ff-b4a8-516d262e99eb"),
        Player(7, "Jakub Worek", "0da84e00-c9f5-5d23-82b6-9ec1e759c74c"),
    )),
]

if __name__ == "__main__":
    rebuild("1467142686", "2016", {"Shred30": 7}, DIVISIONS)
