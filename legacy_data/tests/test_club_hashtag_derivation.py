"""
test_club_hashtag_derivation.py
===============================

Holds the club hashtag rule both club loaders share. A club's hashtag is its
permanent public address, so it names the country and the place, and a club that
shares its place is told apart by its own name, never by a number.

The expected hashtags live in tests/fixtures/clubHashtagCases.json, which the
app's own derivation test also reads: a club loaded here and the same club
promoted in the app must get one hashtag.

Run from repo root:
    python -m pytest legacy_data/tests/test_club_hashtag_derivation.py -v
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = REPO_ROOT / "legacy_data" / "scripts"
CASES = json.loads((REPO_ROOT / "tests" / "fixtures" / "clubHashtagCases.json").read_text(encoding="utf-8"))

sys.path.insert(0, str(SCRIPTS))
_spec = importlib.util.spec_from_file_location("club_curation", SCRIPTS / "club_curation.py")
curation = importlib.util.module_from_spec(_spec)
sys.modules["club_curation"] = curation
_spec.loader.exec_module(curation)


def test_every_shared_case_derives_its_hand_written_hashtag():
    assert len(CASES) > 0
    wrong = []
    for case in CASES:
        got = curation.derive_club_tag(
            case["name"], case["country"], case["city"], case["region"], set(case["taken"]))
        if got != case["tag"]:
            wrong.append(f"{case['why']}: {got!r}, expected {case['tag']!r}")
    assert wrong == []


def _club(key: str, name: str, city: str = "Paris", launch: bool = True) -> dict:
    return {"legacy_club_key": key, "name": name, "country": "France", "city": city,
            "region": "", "launch": launch}


def test_the_city_named_club_takes_the_plain_hashtag_whatever_the_row_order():
    rows = [_club("crew", "Les Rois"), _club("city", "Paris Footbag Club")]
    for order in (rows, rows[::-1]):
        tags, unnamed = curation.assign_club_tags(order, set(), {})
        assert tags == {"city": "#club_france_paris", "crew": "#club_france_paris_rois"} or \
            tags == {"city": "#club_france_paris", "crew": "#club_france_paris_les_rois"}
        assert unnamed == []


def test_a_launch_club_chooses_before_one_that_is_not_live_at_launch():
    rows = [_club("later", "Paris Footbag Club", launch=False), _club("launch", "Les Rois")]
    tags, unnamed = curation.assign_club_tags(rows, set(), {})
    assert tags == {"launch": "#club_france_paris"}
    assert [line.split(" ")[0] for line in unnamed] == ["later"]


def test_a_hand_picked_hashtag_wins_and_is_reserved_from_every_other_club():
    rows = [_club("a", "Paris Footbag Club"), _club("b", "Les Rois")]
    tags, _ = curation.assign_club_tags(rows, set(), {"b": "#club_france_paris"})
    assert tags == {"b": "#club_france_paris"}


def test_the_hand_picked_file_refuses_an_unusable_or_repeated_hashtag(tmp_path: Path):
    head = "legacy_club_key,hashtag_slug,reason\n"
    path = tmp_path / "club_hashtags.csv"
    path.write_text(head + "a,france_paris,why\nb,france_lyon,why\n", encoding="utf-8")
    assert curation.load_club_hashtags(path) == {"a": "#club_france_paris", "b": "#club_france_lyon"}
    for bad in ("a,France Paris,why\n", "a,,why\n", "a,france_paris,why\nb,france_paris,why\n"):
        path.write_text(head + bad, encoding="utf-8")
        with pytest.raises(SystemExit):
            curation.load_club_hashtags(path)


def test_the_generic_word_list_equals_the_app_list():
    source = (REPO_ROOT / "src" / "services" / "clubTag.ts").read_text(encoding="utf-8")
    block = source.split("const GENERIC_CLUB_WORDS = new Set([", 1)[1].split("]", 1)[0]
    app = {w.strip().strip("'") for w in block.replace("\n", " ").split(",") if w.strip()}
    assert app == curation.GENERIC_CLUB_WORDS
