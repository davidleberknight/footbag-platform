#!/usr/bin/env python3
"""
patch_placements_v164_rebuild_defrance2007_shred_big_sick.py

Rebuilds Shred 30 at the 9e Open de France de Footbag 2007 (event 1183729267)
and restores the Big 1 and Sick 3 contests beside it, from the page's results.

The page lists "Shred 30" with sixteen places, then "Big 1" with thirteen and
"Sick 3" with twelve, each name followed by its trick. The lock had read neither
later heading: it filed part of the Big 1 list under Shred 30 (21 rows, two
players at several places, two of them with the trick left in the name) and had
lost the rest of Big 1 and all of Sick 3.

Players keep the identities the lock gave them ("Max Kerkoff" is the lock's Max
Kerkhoff, "Oxana Prihotko" its Oxana Prikhodko, "Slava Sidorin" its Slawa
Sidorin, "Paloma Mayo" its Paloma Pujol Mayo, and the lock's id for "Dimitar
Dimitrov" is the persons-truth record of that name). The page's "René Ruhr" and
"René Rühr", with the accented letters lost, are Rene Ruehr, whose persons-truth
record carries both spellings; Joel Roset, whom the lock has nowhere else at
this event, is his persons-truth record.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v164_rebuild_defrance2007_shred_big_sick.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

KALDANY = ("Serge Kaldany", "8983b558-9cb9-5a25-bb28-589435a8f34e")
KERKHOFF = ("Max Kerkhoff", "ce7e0e5a-0d7f-542c-8d5d-fb4895184909")
AEBERLI = ("Tina Aeberli", "6c84f5b5-7da4-5b72-bdd7-453421a3c3d8")
WAGNER = ("Jakob Wagner", "c90a00eb-95d7-5375-a769-b71cbce34d87")
BENDA = ("Milan Benda", "0b3204c8-7e99-586e-aeb2-4186d0901fe3")
BOUCOIRAN = ("Maxime Boucoiran", "8069a4cf-1543-5a0a-bf83-92edff9e120f")
DUCHESNE = ("Sebastien Duchesne", "6dd904b7-11c6-5d62-af34-dad61040e67e")
RUEHR = ("Rene Ruehr", "9585ffd8-cc96-528e-ba4a-4211da8cef00")
DIMITROV = ("Dimitar Dimitrov", "90d8f87f-5a27-5bee-a520-21eef47922bc")
TRENNER = ("Alexander Trenner", "24ffb4bb-a58e-54d8-b0d9-06b989c794cd")
DAOUK = ("Karim Daouk", "eb025239-b9ab-5cef-9307-7639f88a225a")
MASSELIS = ("Jeremy Masselis", "1f864e5e-28bc-5370-8f30-49bc3c65c64c")
ROMITI = ("Julien Romiti", "ad56005f-3da3-5f45-99c3-a691e7e6773c")
PRIKHODKO = ("Oxana Prikhodko", "4e02fcd5-e3dd-540d-aa12-776f79332aa7")
MINGARD = ("Yves Mingard", "c4f49339-ef54-500b-bedc-3e3ae2e081e1")
APPOLONIO = ("Julien Appolonio", "2f3d1d48-2e06-57f0-bca0-5211c668f88f")
ROSET = ("Joel Roset", "a16f307e-68d5-5ad4-be8f-234aeefc45fc")
TIFFOU = ("Augustin Tiffou", "4ea3ca6a-daf2-5ea6-aa76-f521e7cac688")
SIDORIN = ("Slawa Sidorin", "8781b759-cc12-5efa-bfcd-c2595866382f")
VLCEK = ("Jan Vlcek", "446b5d82-318c-5584-8834-66ec244c20cb")
MAYO = ("Paloma Pujol Mayo", "6d92df68-6db3-56cf-980f-4a36a11389ea")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair."""
    return tuple(Player(i, *p) for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Shred 30", "freestyle", "complete", ranked(
        KALDANY, KERKHOFF, AEBERLI, WAGNER, BENDA, BOUCOIRAN, DUCHESNE, RUEHR, DIMITROV,
        TRENNER, DAOUK, MASSELIS, ROMITI, PRIKHODKO, MINGARD, APPOLONIO)),
    Division("Big 1", "freestyle", "complete", ranked(
        KALDANY, BENDA, DIMITROV, ROSET, DAOUK, TIFFOU, AEBERLI, BOUCOIRAN, TRENNER,
        ROMITI, RUEHR, SIDORIN, APPOLONIO)),
    Division("Sick 3", "freestyle", "complete", ranked(
        KALDANY, VLCEK, BENDA, ROSET, KERKHOFF, DAOUK, DIMITROV, TRENNER, AEBERLI,
        MASSELIS, MAYO, ROMITI)),
]

if __name__ == "__main__":
    rebuild("1183729267", "2007", {"Shred 30": 21}, DIVISIONS)
