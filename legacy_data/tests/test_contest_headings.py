"""
test_contest_headings.py
========================

A contest heading the canonicalizer does not recognise is read as a line of the
contest above it, so the unrecognised contest's whole list joins that contest:
a Video Contest's places merged into Golf or 2-Square, and a Big 1 and a
2-Square list merged into Sick 3. These pin the recognition of those headings,
the discipline each contest lands in, and that recognising "video" does not turn
a narrative sentence into a contest.

Run from repo root:
    python -m pytest legacy_data/tests/test_contest_headings.py -v
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
CANON = REPO_ROOT / "legacy_data" / "pipeline" / "02_canonicalize_results.py"

_spec = importlib.util.spec_from_file_location("canon_contest_headings", CANON)
canon = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = canon
_spec.loader.exec_module(canon)


def test_a_video_contest_heading_starts_a_contest():
    # Defect caught: a Video Contest's places read as more places of the contest
    # above it, so a Worlds golf podium shows the video winners.
    for heading in ("Video Contest", "VIDEO CONTEST"):
        assert canon.looks_like_division_header(heading), heading


def test_big_1_and_square_game_headings_start_contests():
    # Defect caught: a Big 1, a 2-Square or a 4 Square list merged into the
    # contest above it, giving each of its places players from several contests.
    for heading in ("Big1 (BestTrick)", "Big 1", "2Square", "4 Square"):
        assert canon.looks_like_division_header(heading), heading


def test_a_video_contest_is_a_freestyle_contest():
    # Defect caught: a Video Contest filed under net or another discipline by
    # elimination, so it shows in the wrong part of the event's results.
    assert canon.categorize_division("Video Contest") == "freestyle"


def test_a_line_about_videos_is_not_a_contest():
    # Defect caught: a short gallery line about videos taken for a contest
    # heading, splitting the results that follow it into a contest that never ran.
    # Short and free of narrative words, so only the keyword list decides it.
    assert not canon.looks_like_division_header("Finals videos")
