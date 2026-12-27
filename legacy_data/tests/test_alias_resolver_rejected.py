"""Tests that an alias ruled out by hand never links a name to a player.

A row in overrides/person_aliases.csv whose status is "rejected" records that the
two names are different people. If the resolver applies it anyway, one player is
credited with another's results, twice in the same contest where both entered.
"""
import csv
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pipeline.identity.alias_resolver import AliasResolver  # noqa: E402

PLAYER = "11111111-1111-5111-8111-111111111111"
OTHER = "22222222-2222-5222-8222-222222222222"
PEOPLE = [(PLAYER, "Anna Example"), (OTHER, "Annika Sample")]


def _resolver(tmp_path, *rows):
    path = tmp_path / "person_aliases.csv"
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(["alias", "person_id", "person_canon", "status", "notes"])
        writer.writerows(rows)
    return AliasResolver(aliases_csv=path, canonical_persons=PEOPLE)


@pytest.mark.parametrize("status", ["rejected", "REJECTED", " rejected "])
def test_a_rejected_alias_links_nobody(tmp_path, status):
    resolver = _resolver(tmp_path, ["Ann Example", PLAYER, "Anna Example", status, ""])
    assert resolver.resolve("Ann Example") is None


@pytest.mark.parametrize("status", ["verified", "VERIFIED", "candidate", ""])
def test_every_other_status_still_links(tmp_path, status):
    resolver = _resolver(tmp_path, ["Ann Example", PLAYER, "Anna Example", status, ""])
    assert resolver.resolve("Ann Example") == PLAYER


def test_a_rejected_alias_does_not_block_a_verified_one(tmp_path):
    resolver = _resolver(
        tmp_path,
        ["Ann Example", PLAYER, "Anna Example", "rejected", ""],
        ["Ann Example", OTHER, "Annika Sample", "verified", ""],
    )
    assert resolver.resolve("Ann Example") == OTHER


def test_a_rejected_alias_leaves_the_players_own_name_alone(tmp_path):
    resolver = _resolver(tmp_path, ["Ann Example", PLAYER, "Anna Example", "rejected", ""])
    assert resolver.resolve("Anna Example") == PLAYER
