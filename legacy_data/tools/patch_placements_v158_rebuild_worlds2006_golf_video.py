#!/usr/bin/env python3
"""
patch_placements_v158_rebuild_worlds2006_golf_video.py

Rebuilds Open Golf at the 2006 World Footbag Championships in Frankfurt (event
1135116604) and restores the Video Contest beside it, from the page's results.

The page lists OPEN GOLF with its scores, then "VIDEO CONTEST (Unofficial)" with
five places. The lock had not read the second heading, so it filed the video list
under Open Golf, and had lost the two golfers the page gives no place number:
"Jan Zimmermann 62" under "1 Michal Rog 62", and "Dave 68" under "5 Renato Zülli
68". Their equal scores and the next place number (3 after 1, 7 after 5) make each
a tie for the place above.

Players keep the identities the lock gave them ("Alex Skocki" is the lock's Alex
Shocki, "Renato Zülli" its Renatto Zülli, "Cornu Laurent" its Laurent Cornu);
"Dave" and "Daniel" stay unresolved, as the lock had Daniel.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v158_rebuild_worlds2006_golf_video.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DIVISIONS = [
    Division("Open Golf", "golf", "mostly_complete", (
        Player(1, "Michal Rog", "392ef8ff-d969-5917-8bc5-176805ecb787"),
        Player(1, "Jan Zimmermann", "4122d672-aba7-5e34-a94f-df9602413736"),
        Player(3, "Jason Varvaro", "86e02868-8a77-5e1f-9783-e7b43e95ddb2"),
        Player(4, "Alex Shocki", "001e5271-a041-5a03-9c72-ba12f2737fa3"),
        Player(5, "Renatto Zülli", "73961edb-d45f-5638-9401-1a0de345da6f"),
        Player(5, "Dave"),
        Player(7, "Laurent Cornu", "c14c15c2-84dc-57a2-86f2-cec477d7662d"),
        Player(8, "Daniel"),
    )),
    Division("Video Contest", "freestyle", "complete", (
        Player(1, "Lauri Jaakkola", "d02af1ed-7c5d-5ee3-8dbe-422421ec5b3a"),
        Player(2, "Wiktor Debski", "c917c04b-83fa-5c1a-8f2c-292f24db5616"),
        Player(3, "Dylan Fry", "9aa9e85a-1dbb-54ad-8aed-10bd7e5719ad"),
        Player(4, "Evan Lovely", "bc25cbb5-3010-58ac-8bba-b7b745d309dd"),
        Player(4, "Yves Archambault", "691f48a0-1dbd-5ef5-99ea-13615a7437d2"),
    )),
]

if __name__ == "__main__":
    rebuild("1135116604", "2006", {"Open Golf": 11}, DIVISIONS)
