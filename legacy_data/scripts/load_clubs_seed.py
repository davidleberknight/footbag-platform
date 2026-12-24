#!/usr/bin/env python3
"""Load legacy_data/seed/clubs.csv into the platform SQLite database.

Inserts one tags row (is_standard=1, standard_type='club') and one clubs row
per CSV entry. Skips on conflict (idempotent). Reads DB path from
FOOTBAG_DB_PATH env var, defaulting to ./database/footbag.db.

A seed row whose legacy key the curator retired in overrides/club_duplicates.csv
creates no club, so a duplicate adjudicated once is suppressed on every path that
reads that file.

Hashtag algorithm — #club_{slug}, city-first cascade:
  1. #club_{city_slug}
  2. #club_{country_slug}_{city_slug}
  3. #club_{country_slug}_{city_slug}_{name_slug}
  Fallback (empty city or city==country): #club_{name_slug}, then country prefix.
  4. Append _2, _3, ... as last resort for true duplicates

Slugify: unicode → ASCII, lowercase, non-[a-z0-9] → underscore,
         collapse runs, strip leading/trailing underscores.

Usage:
  python legacy_data/scripts/load_clubs_seed.py [--db path/to/footbag.db]
"""

import argparse
import csv
import hashlib
import os
import re
try:
    import pysqlite3 as sqlite3
except ImportError:
    import sqlite3
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

# Resolve the sibling helper whether this file is run as a script, spawned as a
# subprocess, or spec-loaded by a test (importlib does not add the script's dir).
sys.path.insert(0, str(Path(__file__).resolve().parent))
from _seed_env_guard import refuse_if_deployed_target
from club_curation import assign_club_tags, load_club_duplicate_pairs, load_club_hashtags

CSV_PATH = Path(__file__).parent.parent / "seed" / "clubs.csv"
# URL safety verdicts produced at data-prep time by `npm run verify:seed-urls`.
# Stamping these here means the deployed/booting app never makes a URL callout;
# a club URL with no verdict stays NULL and is hidden by the public read until it
# is verified.
VERDICTS_PATH = Path(__file__).parent.parent / "seed" / "clubs_url_verdicts.csv"
# Curator adjudication of duplicate club rows. Read here rather than restated,
# so a pair declared once suppresses the dropped row everywhere: this loader, the
# candidate classifier and the pre-populated-club cutover all read this one file.
DUPLICATE_OVERRIDES_PATH = Path(__file__).parent.parent / "overrides" / "club_duplicates.csv"
CANDIDATES_PATH = Path(__file__).parent.parent / "clubs" / "out" / "legacy_club_candidates.csv"
EVENTS_PATH = Path(__file__).parent.parent / "event_results" / "canonical_input" / "events.csv"


def load_junk_keys(path: Path = CANDIDATES_PATH) -> tuple[set[str], bool]:
    """The club keys the classifier ruled junk, and whether it could be asked.

    A junk-classified candidate is not a club. The cohort holds advertisements
    carried in a club description, and the public club detail page renders that
    description, so a junk row reaching the clubs table is a public exposure
    rather than untidy data. This loader is the only path that could create one:
    the cutover creates rows for bootstrap-eligible candidates alone.

    Refusing them is unconditional and reads no environment variable. The
    protection for the production build is that it never runs this loader at
    all; this is the second barrier, for any build that does.

    A missing classifier output means the classification is unknown rather than
    empty, which the caller is told about so it can say so. It is the expected
    state on a fresh clone, where no club has been classified yet and none of
    this has run.
    """
    if not path.is_file():
        return set(), False
    with path.open(newline="", encoding="utf-8") as handle:
        return ({(row.get("legacy_club_key") or "").strip()
                 for row in csv.DictReader(handle)
                 if (row.get("classification") or "").strip() == "junk"}, True)


def load_launch_keys(path: Path = CANDIDATES_PATH) -> set[str]:
    """The clubs that are live at launch, from the classifier output; empty where
    it has not run. They choose their hashtags first, so a development database
    shows the hashtags production will."""
    if not path.is_file():
        return set()
    with path.open(newline="", encoding="utf-8") as handle:
        return {(row.get("club_key") or "").strip()
                for row in csv.DictReader(handle)
                if (row.get("bootstrap_eligible") or "").strip() == "1"}


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def stable_id(prefix: str, *parts: str) -> str:
    raw = "||".join(str(p) for p in parts)
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:24]
    return f"{prefix}_{digest}"


def load_duplicate_drop_keys(path: Path = DUPLICATE_OVERRIDES_PATH) -> set[str]:
    """Legacy club keys the curator retired as duplicates, so this loader creates
    no club for them. Only the retired side matters here, because the kept club
    loads from its own seed row. Parsing lives in the shared club-curation module.
    """
    return set(load_club_duplicate_pairs(path))


def load_csv(path: Path) -> list[dict[str, str]]:
    with path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return [{k: (v or "") for k, v in row.items()} for row in reader]


def load_verdicts(path: Path) -> dict[str, dict[str, str | None]]:
    """Map legacy_club_key -> {external_url, validated_at, quarantine_reason}.

    The verdict is applied only when its external_url still matches the seed row,
    so a URL changed since the last verify run is treated as unverified. Missing
    file -> empty map (every URL then loads unverified and stays hidden).
    """
    if not path.exists():
        return {}
    out: dict[str, dict[str, str | None]] = {}
    with path.open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            key = (row.get("legacy_club_key") or "").strip()
            if not key:
                continue
            out[key] = {
                "external_url": row.get("external_url") or "",
                "validated_at": (row.get("validated_at") or "") or None,
                "quarantine_reason": (row.get("quarantine_reason") or "") or None,
            }
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--db",
        default=os.environ.get("FOOTBAG_DB_PATH", "database/footbag.db"),
    )
    ap.add_argument("--clubs-csv", default=str(CSV_PATH))
    ap.add_argument("--verdicts-csv", default=str(VERDICTS_PATH))
    ap.add_argument("--duplicates-csv", default=str(DUPLICATE_OVERRIDES_PATH))
    ap.add_argument(
        "--candidates-csv", default=str(CANDIDATES_PATH),
        help="classifier output naming each club's classification; its junk "
             "cohort is never loaded, whatever the environment asks for")
    ap.add_argument(
        "--events-csv", default=str(EVENTS_PATH),
        help="canonical events file whose host_club text links an event to its club")
    args = ap.parse_args()

    refuse_if_deployed_target(args.db)

    # Cutover builds set CLUBS_SEED=no so this dev-convenience loader (all 311
    # seed clubs) does not run, leaving Phase H
    # (clubs/scripts/06_cutover_pre_populated_clubs.py) as the sole creator of
    # live `clubs` rows at cutover. Mirrors the CURATOR_SEED default-yes convention.
    if os.environ.get("CLUBS_SEED", "yes") == "no":
        print(
            "Skipping clubs seed (CLUBS_SEED=no); Phase H "
            "(06_cutover_pre_populated_clubs.py) is the sole live-club creator at cutover."
        )
        return

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"ERROR: database not found at {db_path}", file=sys.stderr)
        sys.exit(1)

    clubs_csv = Path(args.clubs_csv)
    verdicts_csv = Path(args.verdicts_csv)
    if not clubs_csv.exists():
        print(f"ERROR: clubs CSV not found at {clubs_csv}", file=sys.stderr)
        print("It is a committed file; restore it from git.", file=sys.stderr)
        sys.exit(1)

    rows = load_csv(clubs_csv)
    verdicts = load_verdicts(verdicts_csv)
    duplicate_drop_keys = load_duplicate_drop_keys(Path(args.duplicates_csv))
    junk_keys, classification_known = load_junk_keys(Path(args.candidates_csv))
    if not classification_known:
        print(
            f"NOTE: no classifier output at {args.candidates_csv}, so no club can "
            f"be recognised as junk here. Expected on a fresh clone. The "
            f"production build does not reach this loader at all."
        )
    ts = now_iso()

    con = sqlite3.connect(db_path)
    con.execute("PRAGMA foreign_keys = ON")

    # Pre-load any club tags already in DB so collision check spans both
    # existing rows and the current batch being inserted.
    existing = {r[0] for r in con.execute(
        "SELECT tag_normalized FROM tags WHERE standard_type = 'club'"
    )}

    # Every club still to be created gets its hashtag here, as one batch. A club
    # no hashtag can tell apart from a neighbour is not created, and is named
    # below: it is most likely that neighbour recorded twice, and its hashtag
    # would be its permanent address.
    launch_keys = load_launch_keys(Path(args.candidates_csv))
    present = {r[0] for r in con.execute("SELECT id FROM clubs")}
    tags_by_key, unnamed = assign_club_tags(
        [
            {**row, "launch": row["legacy_club_key"] in launch_keys}
            for row in rows
            if row["legacy_club_key"] not in duplicate_drop_keys
            and row["legacy_club_key"] not in junk_keys
            and stable_id("club", row["legacy_club_key"]) not in present
        ],
        existing,
        load_club_hashtags(),
    )

    inserted_tags = 0
    inserted_clubs = 0
    # Two different reasons a seed row creates no club, kept apart so the counts
    # stay honest: the curator retired the row as a duplicate, or the club was
    # already in the database from an earlier run.
    skipped_duplicates = 0
    skipped_present = 0
    skipped_junk = 0
    skipped_unnamed = 0
    stamped_verdicts = 0

    with con:
        for row in rows:
            key = row["legacy_club_key"]
            if key in duplicate_drop_keys:
                skipped_duplicates += 1
                continue
            if key in junk_keys:
                # Not a club. The cohort carries advertisements inside club
                # descriptions, and the public detail page renders them.
                skipped_junk += 1
                continue
            name = row["name"]

            if key not in tags_by_key:
                if stable_id("club", key) in present:
                    skipped_present += 1
                else:
                    skipped_unnamed += 1
                continue
            tag_normalized = tags_by_key[key]
            # tag_display preserves the computed normalized form (already lowercase)
            tag_display = tag_normalized

            # club_id and tag_id are stable across re-runs — keyed on legacy_club_key
            club_id = stable_id("club", key)
            tag_id = stable_id("tag", "club", key)

            # Insert tag (skip on conflict — tag_normalized is unique)
            cur = con.execute(
                """
                INSERT OR IGNORE INTO tags
                  (id, created_at, created_by, updated_at, updated_by, version,
                   tag_normalized, tag_display, is_standard, standard_type)
                VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?, 1, 'club')
                """,
                (tag_id, ts, ts, tag_normalized, tag_display),
            )
            inserted_tags += cur.rowcount

            # External-URL safety verdict (data-prep time; see VERDICTS_PATH).
            # Applied only when the verdict still matches this row's URL; an
            # unmatched or absent verdict leaves the columns NULL so the public
            # read hides the URL until it is verified.
            ext_url = row["external_url"] or None
            verdict = verdicts.get(key)
            ext_validated_at = None
            ext_quarantine = None
            if ext_url and verdict and verdict["external_url"] == ext_url:
                ext_validated_at = verdict["validated_at"]
                ext_quarantine = verdict["quarantine_reason"]
                if ext_validated_at or ext_quarantine:
                    stamped_verdicts += 1

            # Insert club (skip on conflict — id is PRIMARY KEY)
            cur = con.execute(
                """
                INSERT OR IGNORE INTO clubs
                  (id, created_at, created_by, updated_at, updated_by, version,
                   name, description, city, region, country,
                   external_url,
                   external_url_validated_at, external_url_quarantine_reason,
                   status, hashtag_tag_id)
                VALUES (?, ?, 'seed', ?, 'seed', 1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
                """,
                (
                    club_id, ts, ts,
                    name,
                    row["description"],
                    row["city"],
                    row["region"] or None,
                    row["country"],
                    ext_url,
                    ext_validated_at,
                    ext_quarantine,
                    tag_id,
                ),
            )
            if cur.rowcount:
                inserted_clubs += 1
            else:
                skipped_present += 1

    for line in unnamed:
        print(f"  no hashtag tells this club apart from another in the same place: {line}")

    # Resolve events.host_club_id from canonical events.csv host_club text.
    # Match on normalized club name; unmatched values (federation hosts
    # NHSA/WFA, hosts not in seed/clubs.csv) stay NULL. The pipeline's host-club
    # step runs before this in a full build and links an event either to a
    # club or to its old legacy club record, never both; its decision stands,
    # so only an event holding neither link is linked here.
    events_csv = Path(args.events_csv)
    if events_csv.exists():
        def normalize_name(s: str) -> str:
            s = unicodedata.normalize("NFKD", s or "")
            s = "".join(c for c in s if not unicodedata.combining(c))
            s = s.lower()
            s = re.sub(r"^\d+\.\s*", "", s)
            s = re.sub(r"[^a-z0-9]+", " ", s)
            return re.sub(r"\s+", " ", s).strip()

        name_to_club_id = {
            normalize_name(name): club_id
            for club_id, name in con.execute("SELECT id, name FROM clubs")
        }
        with events_csv.open("r", encoding="utf-8", newline="") as f:
            events_rows = list(csv.DictReader(f))

        host_matched = 0
        host_already_linked = 0
        host_unmatched: set[str] = set()
        with con:
            for row in events_rows:
                host = (row.get("host_club") or "").strip()
                if not host:
                    continue
                club_id = name_to_club_id.get(normalize_name(host))
                if not club_id:
                    host_unmatched.add(host)
                    continue
                cur = con.execute(
                    "UPDATE events SET host_club_id = ?, updated_at = ?, updated_by = 'seed' "
                    "WHERE id = ? AND host_club_id IS NULL "
                    "AND host_legacy_club_candidate_id IS NULL",
                    (club_id, ts, row["event_key"]),
                )
                if cur.rowcount:
                    host_matched += 1
                elif con.execute(
                    "SELECT 1 FROM events WHERE id = ?", (row["event_key"],)
                ).fetchone():
                    host_already_linked += 1
        print(
            f"Resolved host_club_id on {host_matched} events; "
            f"{host_already_linked} already linked by the host-club step and left as they were; "
            f"{len(host_unmatched)} distinct host_club values unmatched."
        )
    else:
        print(f"WARN: events CSV not found at {events_csv}; skipping host_club_id resolution.")

    con.close()

    print(
        f"Done. tags inserted: {inserted_tags}, clubs inserted: {inserted_clubs}, "
        f"clubs skipped (retired as duplicate): {skipped_duplicates}, "
        f"clubs skipped (classified junk): {skipped_junk}, "
        f"clubs skipped (already present): {skipped_present}, "
        f"clubs skipped (no hashtag tells them apart): {skipped_unnamed}, "
        f"url verdicts stamped: {stamped_verdicts}."
    )


if __name__ == "__main__":
    main()
