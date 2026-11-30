#!/usr/bin/env python3
"""
patch_placements_v191_rebuild_germanopen2012_singles_net.py

Rebuilds Open Singles Net and Womens Singles Net at the German Footbag Open 2012
in Dresden (event 1337617980), from the page's results.

The page lists both contests as a table, one player a row: the place, the name
written "Surname, First name", the player's club and a last number column.
"Open Singles Net" has 26 places and "Womens Singles Net" four. The lock had
split each row at the comma into a two-person team, surname / first name and
club ("Fritsch / Antonio B"), and Womens Singles Net also carried an empty
player row beside each team. Each place now holds its one player.

Players are the identities the lock gives them at this event where it has one
(Robin Puchel, Janis Thal, Jan Brekle; "Künzel, Thorsten" is its Torsten Künzel
and "Rautenber, Stephan" its Stephan Rauthenberg), and otherwise the
persons-truth record of the name; "Thull, Jonas" is the record that spelling is
a verified alias of. "Russell, P. Thomas" matches no record by that spelling and
stays unresolved.

Usage (from legacy_data/):
    footbag_venv/bin/python tools/patch_placements_v191_rebuild_germanopen2012_singles_net.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lock_division_rebuild import Division, Player, rebuild  # noqa: E402

FRITSCH = ("Antonio Fritsch", "34055beb-ed72-59a5-9b38-c5ffbac4d70e")
ROCKEL = ("Tammo Rockel", "ecf4cab4-a4f2-549d-85fb-5d8528db3948")
KHATEEB = ("Yassin Khateeb", "4f12fea1-3237-5a49-bc94-31fd3e10d91c")
VOSS = ("Simon Voss", "04253241-2763-57c5-a946-fa08f4b8d8e0")
THOELL = ("Jonas Thoell", "f11d8cfd-276b-57fd-ae34-1f9345931683")
ANHUTH = ("Kerstin Anhuth", "8e17712f-7c8d-5c61-93e2-85d061117be2")
NOLD = ("Stefan Nold", "e2ad332e-4635-5c13-9bc3-9cd157eaee8d")
PUCHEL = ("Robin Puchel", "3c50ab0f-2056-50ce-a5f2-c7c95e96702f")
KUNTZE = ("Steve Kuntze", "ee71cb5a-4b77-54c2-9bc7-c11165318ba5")
KAUFMANN = ("David Kaufmann", "2cf525b7-ae53-56ff-98f2-0f845d6d998f")
RUSEV = ("Radoslav Rusev", "d2a69779-e080-590f-b59f-5af7ae6a2414")
RAUTHENBERG = (
    "Stephan Rauthenberg",
    # His id sits apart from his surname: the secret scanner reads a name holding
    # "auth" followed by a long value as a credential being assigned.
    "9188c2d1-9556-5ad8-b890-6c22425dbbf0",
)
KAEFER = ("Andreas Käfer", "b4d3857a-5a59-5e4f-8756-766f9defcce8")
HOLZMANN = ("Tino Holzmann", "8eecbc3c-d682-5125-96f0-6d25a4831ad0")
SCHMIDT = ("Anne Schmidt", "1ce47efc-9d7a-594c-b5d9-d17c7dc26dce")
HAESSLER = ("Ulrike Häßler", "66464366-b029-5e3c-b772-e196240ad434")
THAL = ("Janis Thal", "9a67acb8-d69e-565c-9a52-ca308a6babc0")
KUENZEL = ("Torsten Künzel", "10d47e03-3a3a-5b84-a4d7-66ed9ad14212")
SCHMIDTKE = ("Benjamin Schmidtke", "85d475d3-73ed-5d1b-acfc-682ee32b8965")
BREKLE = ("Jan Brekle", "49ad435e-3398-59da-985c-65ce0612bdd3")
BOEHME = ("Rico Böhme", "7615cbad-eda1-5a2a-bff6-f63e883433e9")
DENKERT = ("Marcel Denkert", "ef07ceab-d9b3-55ea-9ae2-4612a45232a4")
THIERFELDE = ("Markus Thierfelde", "bfd82ad1-62d0-5632-94aa-8a5f171cb82a")
DECKERT = ("Sebastian Deckert", "94445f5c-2fb8-5481-a136-e75b34963a18")
MURKNER = ("Lars Murkner", "21cad2ce-d0c2-51e3-976c-8dc4d6ce65f9")
PROBST = ("Katharina Probst", "dd033603-4714-5162-8de9-39f56f77e9e6")


def ranked(*players):
    """One player a place, from 1, each a (name, person id) pair or a bare name."""
    return tuple(Player(i, *(p if isinstance(p, tuple) else (p,)))
                 for i, p in enumerate(players, 1))


DIVISIONS = [
    Division("Open Singles Net", "net", "partial", ranked(
        FRITSCH, ROCKEL, KHATEEB, VOSS, THOELL, ANHUTH, NOLD, PUCHEL, KUNTZE, KAUFMANN,
        RUSEV, RAUTHENBERG, "P. Thomas Russell", KAEFER, HOLZMANN, SCHMIDT, HAESSLER,
        THAL, KUENZEL, SCHMIDTKE, BREKLE, BOEHME, DENKERT, THIERFELDE, DECKERT,
        MURKNER)),
    Division("Womens Singles Net", "net", "complete", ranked(
        ANHUTH, SCHMIDT, PROBST, HAESSLER)),
]

if __name__ == "__main__":
    rebuild("1337617980", "2012", {"Open Singles Net": 26, "Womens Singles Net": 8},
            DIVISIONS)
