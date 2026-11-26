#!/usr/bin/env python3
"""
patch_placements_v168_rebuild_springjam2008_request_square.py

Rebuilds the Request Contest at Montreal Spring Jam 3 in 2008 (event
1206161350) and restores the 2-Square contest beside it, from the page's
results.

The page lists "Request Contest" with four places, then "2square" with four. The
lock had not read the second heading, so it filed both lists under the Request
Contest (seven rows, two players at three places, and the 3rd-placed "Kolo" of
2-Square lost). Players keep the identities the lock gave them; "Kolo", given by
nickname only, stays unresolved, as the lock has him at other events.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v168_rebuild_springjam2008_request_square.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

DUCHESNE = ("Sebastien Duchesne", "6dd904b7-11c6-5d62-af34-dad61040e67e")

DIVISIONS = [
    Division("Request Contest", "freestyle", "complete", (
        Player(1, "Johnny Suderman", "11279fb2-7b1b-5ba0-b94f-11346120220c"),
        Player(2, "Scott Bevier", "e1b0b026-9914-5ebb-8321-fe835ac96c25"),
        Player(3, "Will Digges", "457cdaa2-3ec3-5aed-b340-708420125d7c"),
        Player(4, *DUCHESNE),
    )),
    Division("2-Square", "sideline", "partial", (
        Player(1, "Marc Giard", "c7f3770c-6ebc-5e28-aeb0-c7913a67576f"),
        Player(2, *DUCHESNE),
        Player(3, "Kolo"),
        Player(4, "Tom Kotsakos", "5dd45023-8247-57f7-be12-df4702a96951"),
    )),
]

if __name__ == "__main__":
    rebuild("1206161350", "2008", {"Request Contest": 7}, DIVISIONS)
