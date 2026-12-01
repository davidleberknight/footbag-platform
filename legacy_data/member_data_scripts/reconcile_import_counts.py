#!/usr/bin/env python3
"""What the member load should have left in the database, reconciled stage by stage.

The cutover's post-import check asks that every difference between the delivered
member data and the rows loaded is a named, counted exclusion, and that key
columns of the loaded rows match the data they were loaded from. The loaded
database is on the host and the files that explain it are on this machine, so
this script does this machine's half: it walks the member intake's own files,
proves each stage dropped only what a named file accounts for, and prints what
the database must therefore hold, as counts and digests. The operator script
scripts/verify-final-import.sh compares those with the host's own counts.

The stages, each the file the next one reads:
  delivered   the published member CSV in the private checkout
  final       the same rows with the honours joined (every row kept)
  reconciled  the honours carried over the proposed links (every row kept)
  merged      the duplicate accounts collapsed: exactly the losers the merge map
              names are gone. A load without the account rulings has neither
              file and loads the reconciled CSV.
  loaded      what the loader kept: every row of its input except those its
              exclusions file records as dropped (pulled-back rows are loaded).

The spot columns are ones the loader copies through unchanged apart from its own
trimming and flag reading, which are imported from the loader rather than
restated, so the two cannot drift. Columns the loader rewrites (emails it clears,
names it repairs) are not spot columns, because no export value predicts them.

Reads only. Prints no member id, name or address: only counts and SHA-256
digests. Exit 0 when every stage reconciles, 1 when one does not or a file is
missing.

Usage (from the repository root):
    legacy_data/footbag_venv/bin/python \\
        legacy_data/member_data_scripts/reconcile_import_counts.py
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MDS = ROOT / "legacy_data" / "member_data_scripts"
OUT = MDS / "out"

sys.path.insert(0, str(MDS))
import load_legacy_export as lle  # noqa: E402

DEFAULTS = {
    "delivered": ROOT / "footbag_private_repo" / "legacy-publish" / "legacy_members.csv",
    "final": OUT / "legacy_members_final.csv",
    "reconciled": OUT / "legacy_members_reconciled.csv",
    "merged": OUT / "legacy_members_merged.csv",
    "merge_map": OUT / "stage_a_merged_accounts.csv",
    "exclusions": OUT / "legacy_export_exclusions.csv",
}

PRODUCER = ("it is written by the member intake that ./deploy_to_aws.sh --all-data runs "
            "(legacy_data/member_data_scripts/run_legacy_members.sh); run the deploy, "
            "then this check")

# Copied by the loader as the trimmed value, empty meaning NULL.
TEXT_SPOT_COLUMNS = ["legacy_user_id", "country"]
# Read by the loader through its own flag reader into 0 or 1.
FLAG_SPOT_COLUMNS = [
    "is_bap",
    "legacy_ever_paid_tier2",
    "legacy_ever_paid_tier1_lifetime",
    "legacy_tier1_annual_active_at_cutover",
]
SPOT_COLUMNS = TEXT_SPOT_COLUMNS + FLAG_SPOT_COLUMNS

# The loader's exclusion rule for an exact repeat of an earlier row: the first
# copy carries the account, so the id itself is not dropped.
DUPLICATE_RULE = "duplicate"
# Recorded by the loader for a row with no id at all.
MISSING_ID = "<missing-id>"
# A shared-login collision drops the row even when an earlier rule had pulled it
# back.
USER_ID_CONFLICT = "user_id_conflict"


class ReconcileFailure(Exception):
    """A stage that does not reconcile. The message carries counts only."""


def read_member_csv(path: Path, stage: str) -> tuple[list[str], list[dict[str, str]], dict[str, str]]:
    """The ids in file order, the rows, and the loader's header mapping."""
    if not path.is_file():
        raise ReconcileFailure(f"the {stage} member CSV is missing ({path}); {PRODUCER}")
    with path.open(encoding="utf-8", newline="") as fh:
        reader = csv.DictReader(fh)
        headers = [h for h in (reader.fieldnames or []) if h is not None]
        mapping = lle.resolve_headers(headers)
        rows = list(reader)
    id_header = mapping["legacy_member_id"]
    ids = [(r.get(id_header) or "").strip() for r in rows]
    return ids, rows, mapping


def _value(row: dict[str, str], mapping: dict[str, str], name: str) -> str:
    header = mapping.get(name)
    return (row.get(header) or "").strip() if header else ""


def _digest(lines: list[str]) -> str:
    h = hashlib.sha256()
    for line in lines:
        h.update(line.encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()


def _by_id_bytes(ids):
    # The host orders by SQLite's binary collation, which compares the UTF-8
    # bytes; sorting Python strings by code point would differ only outside the
    # basic plane, and ordering by bytes leaves no case to argue about.
    return sorted(ids, key=lambda s: s.encode("utf-8"))


def unnamed(stage: str, rows_in: int, rows_out: int) -> ReconcileFailure:
    """A stage whose output is not its input less what a named file accounts for."""
    lost = rows_in - rows_out
    if lost > 0:
        return ReconcileFailure(f"{stage}: {lost} rows dropped with no named exclusion")
    return ReconcileFailure(
        f"{stage}: {rows_in} rows accounted for in, {rows_out} out; the rows out are not the "
        "rows in less what a named file records")


def same_rows(before: list[str], after: list[str], stage: str) -> None:
    """A stage that keeps every row: the same ids, the same number of times."""
    if sorted(before) != sorted(after):
        raise unnamed(stage, len(before), len(after))


def merge_stage(reconciled: list[str], merged: list[str], map_path: Path) -> int:
    """Rows the merge dropped must be exactly the losers its map names."""
    if not map_path.is_file():
        raise ReconcileFailure(f"the merge map is missing ({map_path}) beside a merged CSV; {PRODUCER}")
    with map_path.open(encoding="utf-8", newline="") as fh:
        losers = {(r.get("loser_legacy_member_id") or "").strip() for r in csv.DictReader(fh)}
    losers.discard("")
    absent = losers - set(reconciled)
    if absent:
        raise ReconcileFailure(
            f"merge: {len(absent)} loser(s) in the merge map are not in the reconciled CSV, "
            "so the map is not from this build")
    expected = [i for i in reconciled if i not in losers]
    if sorted(expected) != sorted(merged):
        raise unnamed("merge", len(expected), len(merged))
    return len(reconciled) - len(merged)


def load_stage(load_ids: list[str], exclusions_path: Path) -> tuple[set[str], int]:
    """The ids the loader kept, from its input and its exclusions file."""
    if not exclusions_path.is_file():
        raise ReconcileFailure(f"the load's exclusions file is missing ({exclusions_path}); {PRODUCER}")
    with exclusions_path.open(encoding="utf-8", newline="") as fh:
        records = list(csv.DictReader(fh))
    # The pulled_back column marks the id, not the row: a shared-login drop and
    # an exact repeat of a pulled-back account are dropped rows all the same.
    dropped = [r for r in records
               if r.get("exclusion_rule") in (USER_ID_CONFLICT, DUPLICATE_RULE)
               or (r.get("pulled_back") or "0") != "1"]
    present = set(load_ids)
    stray = [r for r in dropped
             if (r.get("legacy_member_id") or "") not in present and r.get("legacy_member_id") != MISSING_ID]
    if stray:
        raise ReconcileFailure(
            f"load: {len(stray)} recorded exclusion(s) name an id the load's input does not "
            "hold, so the exclusions file is not from this build")
    dropped_ids = {r["legacy_member_id"] for r in dropped
                   if r.get("exclusion_rule") != DUPLICATE_RULE and r.get("legacy_member_id") != MISSING_ID}
    kept = {i for i in load_ids if i} - dropped_ids
    if len(load_ids) != len(kept) + len(dropped):
        raise unnamed("load", len(load_ids) - len(dropped), len(kept))
    return kept, len(dropped)


def spot_digests(kept: set[str], rows: list[dict[str, str]], mapping: dict[str, str]) -> dict[str, str]:
    """One digest per spot column over (id, value), the value as the loader stores it.
    The first row for an id is the one the loader keeps; a later exact repeat is
    the one it drops."""
    first: dict[str, dict[str, str]] = {}
    for row in rows:
        pk = _value(row, mapping, "legacy_member_id")
        if pk in kept and pk not in first:
            first[pk] = row
    order = _by_id_bytes(first)
    out = {}
    for col in SPOT_COLUMNS:
        if col in FLAG_SPOT_COLUMNS:
            values = {pk: str(lle.truthy(_value(first[pk], mapping, col))) for pk in order}
        else:
            values = {pk: _value(first[pk], mapping, col) for pk in order}
        out[col] = _digest([f"{pk}\t{values[pk]}" for pk in order])
    return out


def reconcile(paths: dict[str, Path]) -> list[str]:
    """The EXPECT lines, or ReconcileFailure naming the stage that fails."""
    delivered, _, _ = read_member_csv(paths["delivered"], "delivered")
    final, _, _ = read_member_csv(paths["final"], "final")
    same_rows(delivered, final, "honours join")
    reconciled, rec_rows, rec_map = read_member_csv(paths["reconciled"], "reconciled")
    same_rows(final, reconciled, "honours over the proposed links")

    merged_present = paths["merged"].is_file()
    map_present = paths["merge_map"].is_file()
    if merged_present != map_present:
        missing = "merge map" if merged_present else "merged member CSV"
        raise ReconcileFailure(f"the {missing} is missing beside the other merge file; {PRODUCER}")
    if merged_present:
        load_ids, load_rows, load_map = read_member_csv(paths["merged"], "merged")
        merged_away = merge_stage(reconciled, load_ids, paths["merge_map"])
    else:
        load_ids, load_rows, load_map, merged_away = reconciled, rec_rows, rec_map, 0

    kept, excluded = load_stage(load_ids, paths["exclusions"])
    lines = [
        f"EXPECT delivered={len(delivered)}",
        f"EXPECT merged_away={merged_away}",
        f"EXPECT excluded={excluded}",
        f"EXPECT loaded={len(kept)}",
        f"EXPECT ids_sha256={_digest(_by_id_bytes(kept))}",
    ]
    lines += [f"EXPECT col {c}={d}" for c, d in spot_digests(kept, load_rows, load_map).items()]
    return lines


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    for name, default in DEFAULTS.items():
        ap.add_argument(f"--{name.replace('_', '-')}", type=Path, default=default)
    args = ap.parse_args(argv)
    paths = {name: getattr(args, name) for name in DEFAULTS}
    try:
        lines = reconcile(paths)
    except ReconcileFailure as err:
        print(f"NOT RECONCILED: {err}")
        return 1
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
