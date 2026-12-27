#!/usr/bin/env python3
"""
Load full MVFP seed CSVs into the actual Footbag platform SQLite schema.

Usage:
  python legacy_data/event_results/scripts/08_load_mvfp_seed_full_to_sqlite.py \
    --db database/footbag.db \
    --seed-dir legacy_data/event_results/seed/mvfp_full
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import re
import shutil
import sys
from collections import defaultdict
try:
    import pysqlite3 as sqlite3
except ImportError:
    import sqlite3
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "scripts" / "lib"))
from db_cutover_guard import assert_maintainer_db_target  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))  # legacy_data/
from pipeline.identity.person_scopes import (  # noqa: E402
    CANONICAL,
    KNOWN_SCOPES,
    UNRESOLVED_STUB,
)
from pipeline.fold_token import fold_token  # noqa: E402


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def stable_id(prefix: str, *parts: str) -> str:
    raw = "||".join(str(p) for p in parts)
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:24]
    return f"{prefix}_{digest}"


def parse_bool_col(value: str) -> int:
    """Parse a boolean-like CSV field to 0 or 1.

    Accepts: Y/N, 1/0, True/False (case-insensitive), blank → 0.
    Raises ValueError for unrecognised non-empty values.
    """
    v = value.strip().lower()
    if v in ("", "n", "0", "false"):
        return 0
    if v in ("y", "1", "true"):
        return 1
    raise ValueError(f"Unrecognised boolean value: {value!r}")


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open("r", encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        return [{k: (v if v is not None else "") for k, v in row.items()} for row in reader]


DIVISION_STRUCTURE = Path(__file__).resolve().parents[2] / "inputs" / "division_structure.csv"
_GENDERS = {"open", "women", "mixed"}
_CLASSES = {"novice", "intermediate", "open", "masters"}
# Every contested discipline the history holds; each of its division names must
# be listed in the structure before it loads.
STRUCTURED_CATEGORIES = ("net", "freestyle", "golf", "sideline")

DivisionKey = tuple[str, str]   # (discipline_category, discipline_name)

# A doubles team tied at a place another team holds carries this note on each of
# its players ("tied_team:2" for the second team there), set upstream by a
# TIED_TEAM team correction.
TIED_TEAM_RE = re.compile(r"\btied_team:(\d+)\b")


def read_division_structure(path: Path) -> dict[DivisionKey, dict[str, str | None]]:
    """The structured parts of every historical division, keyed by its
    discipline and name.

    Historical names are far from consistent ("Open Doubles Net", "Open Double
    Net", "Net Doubles"), so the game, gender and class each name stands for are
    curated once, here, rather than guessed at load. The discipline is part of the
    key because one name ("Doubles", "Unknown") recurs across disciplines. A row
    carries exactly one of a listed game, a custom game name, or the reason it is
    left unmapped. A row marked withhold is a division the schema cannot yet
    record truthfully, so it is not loaded at all rather than loaded wrong.
    """
    if not path.exists():
        raise SystemExit(
            f"08 aborted: {path} is missing. It is a committed curated input; restore it "
            "from git, then rerun run_pipeline.sh."
        )
    structure: dict[DivisionKey, dict[str, str | None]] = {}
    for lineno, row in enumerate(read_csv(path), start=2):
        category, name = row["discipline_category"].strip(), row["discipline_name"]
        game, custom, reason = (row["game_id"].strip(), row["custom_game_name"].strip(),
                                row["unmapped_reason"].strip())
        gender, klass = row["gender_eligibility"].strip(), row["division_class"].strip()
        withhold = row["withhold"].strip()
        problem = None
        if category not in STRUCTURED_CATEGORIES:
            problem = f"discipline_category {category!r} is not one of {list(STRUCTURED_CATEGORIES)}"
        elif (category, name) in structure:
            problem = "the name is listed twice in its discipline"
        elif sum(bool(v) for v in (game, custom, reason)) != 1:
            problem = "give exactly one of game_id, custom_game_name or unmapped_reason"
        elif gender and gender not in _GENDERS:
            problem = f"gender_eligibility {gender!r} is not one of {sorted(_GENDERS)}"
        elif klass and klass not in _CLASSES:
            problem = f"division_class {klass!r} is not one of {sorted(_CLASSES)}"
        elif withhold not in ("", "0", "1"):
            problem = f"withhold {withhold!r} must be 0, 1 or empty"
        elif withhold == "1" and not reason:
            problem = "a withheld division must give its unmapped_reason"
        if problem:
            raise SystemExit(f"08 aborted: {path.name} line {lineno} ({category}, {name!r}): {problem}.")
        structure[(category, name)] = {
            "game_id": game or None, "custom_game_name": custom or None,
            "gender_eligibility": gender or None, "division_class": klass or None,
            "withhold": withhold == "1",
            # Text shown in parentheses after the generated name, telling apart two
            # different contests one event ran under the same parts.
            "name_qualifier": (row.get("name_qualifier") or "").strip() or None,
        }
    return structure


def unmapped_division_names(seed_disciplines: list[dict[str, str]],
                            structure: dict[DivisionKey, dict[str, str | None]]) -> list[str]:
    """Division names the curated structure does not list, in any contested
    discipline: a new variant the source introduced, which must be mapped before
    it loads."""
    return sorted({
        f"{cat}: {name}" for row in seed_disciplines
        for cat, name in [((row.get("discipline_category") or "").strip(),
                           row.get("discipline_name", "").strip())]
        if cat in STRUCTURED_CATEGORIES and (cat, name) not in structure
    })


_CLASS_LABELS = {"open": "Open", "intermediate": "Intermediate", "novice": "Novice",
                 "masters": "Masters"}
# A level word a source printed for a division the event ran beside its Open one.
_LEVEL_WORD = re.compile(r"\b(advanced?|ultra|pro)\b", re.IGNORECASE)
# The word "team" in a division name, which names a team contest.
_TEAM_WORD = re.compile(r"\bteam\b", re.IGNORECASE)


def division_display_name(division_class: str, gender: str, team_type: str, game: str) -> str:
    """A division's name from its parts, the same rule the platform names a new
    division by: class, then gender (left out when open), then entry size, then
    the game without the word "Footbag", as in "Intermediate Women's Singles Net"."""
    parts = [_CLASS_LABELS.get(division_class, division_class),
             "Women's" if gender == "women" else "Mixed" if gender == "mixed" else "",
             "Doubles" if team_type == "doubles" else "Team" if team_type == "team" else "Singles",
             re.sub(r"^Footbag\s+", "", game)]
    return " ".join(p for p in parts if p)


def generated_division_names(seed_disciplines: list[dict[str, str]],
                             structure: dict[DivisionKey, dict[str, str | None]],
                             game_names: dict[str, str]) -> tuple[dict[tuple[str, str], str], list[str]]:
    """The name each historical division loads under, and the divisions one event
    would still hold twice under one name.

    A division whose structure gives a game and a class takes the generated name,
    with its curated qualifier in parentheses when it has one; any other keeps the
    name it was run under. Where two divisions of one event come out the same and
    a source printed a level word for one of them (Advanced, Ultra, Pro beside the
    event's Open division), that word stands in for the class, so the two stay
    distinct; elsewhere the level is the open class it means. What still collides
    is returned to be resolved at its source, never renamed by guesswork.
    """
    names: dict[tuple[str, str], str] = {}
    raw: dict[tuple[str, str], str] = {}
    for row in seed_disciplines:
        key = (row["event_key"].strip(), row["discipline_key"].strip())
        name = row.get("discipline_name", "").strip()
        raw[key] = name
        parts = structure.get(((row.get("discipline_category") or "").strip(), name))
        game = None
        if parts is not None and not parts["withhold"]:
            game = game_names.get(parts["game_id"] or "") or parts["custom_game_name"]
        if not game or not parts["division_class"]:
            names[key] = name
            continue
        generated = division_display_name(parts["division_class"], parts["gender_eligibility"] or "open",
                                          normalize_team_type(row.get("team_type", ""), name), game)
        if parts.get("name_qualifier"):
            generated += f" ({parts['name_qualifier']})"
        names[key] = generated

    def clashes() -> dict[tuple[str, str], list[tuple[str, str]]]:
        groups: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
        for key, name in names.items():
            groups[(key[0], name.casefold())].append(key)
        return {g: keys for g, keys in groups.items() if len(keys) > 1}

    for keys in clashes().values():
        for key in keys:
            level = _LEVEL_WORD.search(raw[key])
            if level and names[key].startswith("Open "):
                word = level.group(1).title()
                names[key] = ("Advanced" if word == "Advance" else word) + names[key][len("Open"):]
    still = [f"{g[0]}: {names[keys[0]]!r} <- " + ", ".join(repr(raw[k]) for k in keys)
             for g, keys in sorted(clashes().items())]
    return names, still


def backup_db(db_path: Path) -> Path:
    backup_path = db_path.with_suffix(db_path.suffix + ".bak")
    shutil.copy2(db_path, backup_path)
    return backup_path


def normalize_team_type(team_type: str, discipline_name: str = "") -> str:
    t = (team_type or "").strip().lower()
    dn = (discipline_name or "").strip().lower()

    # Entry size is singles, doubles or team, a contest of more than two players
    # that only the historical record holds; mixed is a gender eligibility on a
    # doubles or team division, not an entry size of its own.
    if t in ("doubles", "mixed_doubles"):
        return "doubles"
    if t == "singles":
        return "singles"
    if t == "team":
        return "team"

    if names_team_contest(dn):
        return "team"
    if "double" in dn or "pairs" in dn:
        return "doubles"
    return "singles"


def names_team_contest(discipline_name: str) -> bool:
    """Whether a division's name names a team contest: the word "team" on its own,
    however punctuated ("Team-Freestyle", "(Team)", "Team:"), so "Open Doubles
    Net 12 Teams", which counts doubles entries, does not."""
    return _TEAM_WORD.search(discipline_name or "") is not None


def event_dates(row: dict[str, str]) -> tuple[str, str]:
    """The event's start and end date as the seed gives them. An event whose day
    is unknown is stored as its bare year, which the site renders as the year
    alone; inventing a day would present a guess as history."""
    start = (row.get("start_date") or "").strip() or (row.get("year") or "").strip()
    end = (row.get("end_date") or "").strip() or start
    return start, end


def fabricated_event_dates(seed_events: list[dict[str, str]],
                           loaded: dict[str, tuple[str, str]]) -> list[str]:
    """Event keys whose stored dates are not what the seed supplied. An event the
    seed leaves undated must be stored as exactly its year, so any day or month on
    it was invented; a dated event must be stored as the seed dates it."""
    bad = []
    for row in seed_events:
        key = row["event_key"].strip()
        year = (row.get("year") or "").strip()
        seed_start = (row.get("start_date") or "").strip()
        seed_end = (row.get("end_date") or "").strip()
        expected_start = seed_start or year
        expected_end = seed_end or expected_start
        if loaded.get(key) != (expected_start, expected_end):
            bad.append(key)
    return bad


def unconverted_event_slugs(seed_events: list[dict[str, str]]) -> list[str]:
    """Events whose slug is empty or not in the form the one folding rule gives.
    The slug becomes the event's permanent address and hashtag, so one with a
    letter left unconverted cannot be corrected once it is public."""
    return sorted(
        f"  {(row.get('event_key') or '').strip()}: {slug!r}"
        for row in seed_events
        for slug in [(row.get("event_slug") or "").strip()]
        if not slug or slug != fold_token(slug)
    )


def base_event_hashtag(row: dict[str, str]) -> str:
    """#event_{year}_{slug}, the slug taken from the seed with any leading or
    trailing year removed, since many slugs were generated from event names that
    already contain it and the prefix would double it."""
    event_key = row["event_key"].strip()
    year = (row.get("year") or "").strip()
    slug = (row.get("event_slug") or "").strip().lower().replace(" ", "_") or event_key.lower().replace("-", "_")
    if year and slug.startswith(f"{year}_"):
        slug = slug[len(f"{year}_"):]
    if year and slug.endswith(f"_{year}"):
        slug = slug[: -len(f"_{year}")]
    return f"#event_{year}_{slug}" if year else f"#{slug}"


def _is_worlds(row: dict[str, str]) -> bool:
    return (row.get("event_type") or "").strip().lower() == "worlds"


def _worlds_place(row: dict[str, str]) -> str:
    """The host country, folded; an online Worlds takes "online" for its place."""
    city = fold_token(row.get("city") or "")
    return "online" if city == "online" else fold_token(row.get("country") or "")


def worlds_hashtags(seed_events: list[dict[str, str]]) -> dict[str, str]:
    """The short hashtag of every World Footbag Championships, by event key.

    A Worlds is known by its event type alone, never by its key or name, so a
    warm-up with "worlds" in its key keeps the ordinary form. The form is
    #event_{year}_worlds_{host_country}, so members can type the hashtag they
    already use for the championships. In a year with more than one Worlds in the
    same country the host city replaces the country, and where two share the city
    too, the sanctioning body that ends the event key follows it."""
    worlds = [r for r in seed_events if _is_worlds(r)]
    by_place: dict[tuple[str, str], int] = defaultdict(int)
    by_city: dict[tuple[str, str], int] = defaultdict(int)
    for r in worlds:
        year = (r.get("year") or "").strip()
        by_place[(year, _worlds_place(r))] += 1
        by_city[(year, fold_token(r.get("city") or ""))] += 1
    out: dict[str, str] = {}
    for r in worlds:
        key = r["event_key"].strip()
        year = (r.get("year") or "").strip()
        place = _worlds_place(r)
        if not year or not place:
            raise SystemExit(f"08 aborted: World Championships {key} has no year or host place "
                             "to make its hashtag from; nothing was committed.")
        if by_place[(year, place)] > 1:
            city = fold_token(r.get("city") or "")
            place = city
            if by_city[(year, city)] > 1:
                prefix = f"{year}_worlds_{city}_"
                body = key[len(prefix):] if key.startswith(prefix) else ""
                if not body:
                    raise SystemExit(
                        f"08 aborted: World Championships {key} shares {year} and {city} with "
                        f"another Worlds, and its key does not end in a sanctioning body after "
                        f"{prefix!r} to tell them apart; nothing was committed.")
                place = f"{city}_{body}"
        out[key] = f"#event_{year}_worlds_{place}"
    return out


def event_hashtags(seed_events: list[dict[str, str]], taken: set[str]) -> dict[str, str]:
    """Each event's displayed hashtag, unique case-insensitively among the events
    and against the tags already stored in `taken`.

    The hashtag a member types is the one the page shows, so two events never
    share one: the event first by key keeps the base hashtag and each later one
    takes the next free "_2", "_3". Numbering depends on the event keys alone, so
    a rebuild gives every event the same hashtag."""
    used = {t.lower() for t in taken}
    worlds = worlds_hashtags(seed_events)
    out: dict[str, str] = {}
    for row in sorted(seed_events, key=lambda r: r["event_key"].strip()):
        base = worlds.get(row["event_key"].strip()) or base_event_hashtag(row)
        candidate, n = base, 1
        while candidate.lower() in used:
            n += 1
            candidate = f"{base}_{n}"
        used.add(candidate.lower())
        out[row["event_key"].strip()] = candidate
    return out


def refuse_unloaded(unloaded: dict[str, list[str]]) -> None:
    """Stop the load, before anything is committed, when any seed row could not be
    ingested, naming each reason with its count and a few of the rows."""
    if not any(unloaded.values()):
        return
    lines = [f"  {reason}: {len(rows)} (for example {rows[:3]})"
             for reason, rows in sorted(unloaded.items()) if rows]
    raise SystemExit("08 aborted: seed rows that would not load; nothing was committed.\n"
                     + "\n".join(lines))


def map_event_status(seed_status: str, start_date: str, end_date: str) -> tuple[str, str]:
    s = (seed_status or "").strip().lower()

    if s in {"draft", "pending_approval", "reg_open", "closed", "completed", "canceled"}:
        platform_status = s
    elif s in {"no_results", ""}:
        platform_status = "completed"
    else:
        platform_status = "completed"

    registration_status = "closed" if platform_status in {"closed", "completed", "canceled"} else "open"
    return platform_status, registration_status


# Canonical historical_persons columns loader 08 owns and refreshes from the seed.
# Every other column (aliases, is_deceased, notes, source) is written by
# enrichment, curation, or the identity-patch toolchain, so the reseed upsert
# leaves those untouched on a row that already exists, and the reconciling delete
# refuses to remove a row carrying one rather than dropping the value silently.
# The totals are not among them: they are counted from the loaded results.
SEED_PERSON_OWNED_COLUMNS = (
    "person_name", "legacy_member_id", "country", "first_year", "last_year",
    "bap_member", "bap_nickname",
    "bap_induction_year", "hof_member", "hof_induction_year",
    "freestyle_sequences", "freestyle_max_add", "freestyle_unique_tricks",
    "freestyle_diversity_ratio", "signature_trick_1", "signature_trick_2",
    "signature_trick_3", "source_scope",
)


def count_person_totals(conn) -> int:
    """Set each results-derived person's event and result totals from the results
    linked to them, and return how many persons were counted.

    Only the loaded rows can answer: the build links names to players, gives a tied
    team an entry of its own and withholds unmapped divisions, so a total typed in
    the seed is wrong as soon as any of those changes.

    The first competition year defaults to the earlier of the recorded year and the
    first linked result, and keeps the recorded year when there is no result. The
    other loader's provisional persons are not touched.
    """
    return conn.execute(
        """
        UPDATE historical_persons AS hp
        SET event_count     = counted.events,
            placement_count = counted.results,
            first_year      = MIN(COALESCE(hp.first_year, counted.first_result_year),
                                  COALESCE(counted.first_result_year, hp.first_year))
        FROM (
          SELECT p.person_id,
                 COUNT(DISTINCT ere.event_id) AS events,
                 COUNT(DISTINCT ere.id)       AS results,
                 MIN(CAST(SUBSTR(e.start_date, 1, 4) AS INTEGER)) AS first_result_year
          FROM historical_persons AS p
          LEFT JOIN event_result_entry_participants AS erp
            ON erp.historical_person_id = p.person_id
          LEFT JOIN event_result_entries AS ere ON ere.id = erp.result_entry_id
          LEFT JOIN events AS e ON e.id = ere.event_id
          GROUP BY p.person_id
        ) AS counted
        WHERE counted.person_id = hp.person_id
          AND hp.source_scope IN (?, ?)
        """,
        (CANONICAL, UNRESOLVED_STUB),
    ).rowcount

# The historical_persons columns set by hand, which no seed file carries and this
# loader never writes. Each holds a decision a reseed cannot reproduce, so a
# canonical person carrying one is never deleted for having dropped out of the
# seed: is_deceased closes a historical record to self-claiming, and returning the
# person on a later run without it would re-open a record an administrator
# deliberately closed.
ADMINISTRATOR_OWNED_COLUMNS = ("is_deceased", "aliases", "notes", "source")

# Human-readable owner of each table that can hold a foreign key to
# historical_persons, used in the removed-person abort report. A table not listed
# is reported as an unknown owner rather than silently trusted.
HISTORICAL_PERSON_REFERENCE_OWNERS = {
    "members": "app / member claim",
    "legacy_person_club_affiliations": "enrichment (loader 09)",
    "freestyle_records": "freestyle records (loader 10)",
    "event_result_entry_participants": "loader 08 (cleared earlier in this reseed)",
    "historical_person_redirects": "loader 08 (cleared earlier in this reseed)",
}

# The ruled identity merges, read for the page address each retired record left.
IDENTITY_RULINGS = Path(__file__).resolve().parents[2] / "overrides" / "identity_review_queue.csv"


def historical_person_referencers(conn) -> list[tuple[str, str]]:
    """Every (table, column) foreign key that points at
    historical_persons(person_id), read from the live schema via
    PRAGMA foreign_key_list so a newly-added child table is covered by the
    removed-person guard automatically instead of a hand-maintained list going
    stale.
    """
    tables = [
        r[0]
        for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
    ]
    refs: list[tuple[str, str]] = []
    for table in tables:
        for fk in conn.execute(f"PRAGMA foreign_key_list({table})"):
            # fk columns: (id, seq, table, from, to, on_update, on_delete, match)
            ref_table, from_col, to_col = fk[2], fk[3], fk[4]
            if ref_table == "historical_persons" and to_col in (None, "person_id"):
                refs.append((table, from_col))
    return refs


def references_to_removed_persons(
    conn, referencers: list[tuple[str, str]], removed_ids: set[str]
) -> dict[str, list[tuple[str, str, int]]]:
    """Map each removed person_id still referenced by a live row to the
    (table, column, reference_count) entries pointing at it. An empty removed set
    is a no-op. The removed ids are staged in a temp table so the check stays
    within SQLite's bound-parameter limit even for a large reseed.
    """
    hits: dict[str, list[tuple[str, str, int]]] = {}
    if not removed_ids:
        return hits
    conn.execute("CREATE TEMP TABLE _removed_person_ids (person_id TEXT PRIMARY KEY)")
    try:
        conn.executemany(
            "INSERT OR IGNORE INTO _removed_person_ids VALUES (?)",
            [(pid,) for pid in removed_ids],
        )
        for table, column in referencers:
            rows = conn.execute(
                f"SELECT r.{column} AS pid, COUNT(*) AS n FROM {table} r "
                f"JOIN _removed_person_ids x ON x.person_id = r.{column} "
                f"GROUP BY r.{column}"
            ).fetchall()
            for row in rows:
                hits.setdefault(row["pid"], []).append((table, column, row["n"]))
    finally:
        conn.execute("DROP TABLE _removed_person_ids")
    return hits


def administrator_values_on_removed_persons(
    conn, removed_ids: set[str]
) -> dict[str, tuple[str, list[tuple[str, str]]]]:
    """Map each removed person_id carrying a hand-set value to that person's name
    and the (column, value) pairs it holds, for the removed-person abort report. An
    empty removed set is a no-op. The removed ids are staged in a temp table so the
    check stays within SQLite's bound-parameter limit even for a large reseed. The
    deceased flag counts only when set, since its default asserts nothing; the text
    columns count only when non-empty. Long values are truncated so one verbose
    note cannot swamp the report.
    """
    hits: dict[str, tuple[str, list[tuple[str, str]]]] = {}
    if not removed_ids:
        return hits
    columns = ", ".join(ADMINISTRATOR_OWNED_COLUMNS)
    conn.execute("CREATE TEMP TABLE _admin_value_person_ids (person_id TEXT PRIMARY KEY)")
    try:
        conn.executemany(
            "INSERT OR IGNORE INTO _admin_value_person_ids VALUES (?)",
            [(pid,) for pid in removed_ids],
        )
        rows = conn.execute(
            f"SELECT p.person_id, p.person_name, {columns} FROM historical_persons p "
            "JOIN _admin_value_person_ids x ON x.person_id = p.person_id"
        ).fetchall()
    finally:
        conn.execute("DROP TABLE _admin_value_person_ids")
    for row in rows:
        carried: list[tuple[str, str]] = []
        for column in ADMINISTRATOR_OWNED_COLUMNS:
            value = row[column]
            if column == "is_deceased":
                if value:
                    carried.append((column, "1"))
                continue
            text = (value or "").strip()
            if not text:
                continue
            carried.append((column, f"{text[:60]}..." if len(text) > 60 else text))
        if carried:
            hits[row["person_id"]] = (row["person_name"], carried)
    return hits


def merged_person_redirects(
    rulings: list[dict[str, str]], existing_ids: set[str], canonical_ids: set[str]
) -> tuple[dict[str, str], list[str]]:
    """Map each retired person id to the canonical record its ruling leads to.

    Only a pair ruled one person (SAME) counts, and only once the merged record is
    gone: a record still present has its own page. A record merged into one that
    was itself merged later is followed to the record that remains. A ruling that
    leads to no canonical record is returned as skipped, with both names, and one
    retired id ruled into two different records stops the load, because either
    choice would send a reader to the wrong person.
    """
    merged: dict[str, dict[str, str]] = {}
    for row in rulings:
        retired = (row.get("alias_pid") or "").strip()
        kept = (row.get("canon_pid") or "").strip()
        if (row.get("status") or "").strip() != "SAME" or not retired or not kept:
            continue
        earlier = merged.get(retired)
        if earlier and earlier["canon_pid"].strip() != kept:
            raise SystemExit(
                f"08 aborted: {retired} is ruled the same person as two different records "
                f"({earlier['pair_id']} and {row['pair_id']}). Correct the rulings in "
                "legacy_data/overrides/identity_review_queue.csv and run the load again."
            )
        merged[retired] = row

    redirects: dict[str, str] = {}
    skipped: list[str] = []
    for retired, row in merged.items():
        if retired in existing_ids:
            continue
        seen = {retired}
        target = row["canon_pid"].strip()
        while target not in existing_ids and target in merged and target not in seen:
            seen.add(target)
            target = merged[target]["canon_pid"].strip()
        if target in canonical_ids:
            redirects[retired] = target
        else:
            skipped.append(f"{row['pair_id']}: {row['alias_name']} -> {row['canon_name']}")
    return redirects, skipped


def people_listed_twice_in_one_result(participants: list[dict[str, str]]) -> list[str]:
    """Every (event, discipline, placement, person) a seed links more than once.

    One person cannot hold two slots of one result, so a repeat means two listings
    of a player were kept, or a joined name resolved onto one of its two people.
    This reads the seed rather than the canonical files because the seed builder
    resolves the remaining person ids: a repeat can first exist here. Different
    people at one placement are a tie, and blank ids are unresolved names that say
    nothing about who the person is, so neither counts.
    """
    seen: dict[tuple[str, str, str, str], int] = {}
    for row in participants:
        person_id = (row.get("person_id") or "").strip()
        if not person_id:
            continue
        key = (row["event_key"], row["discipline_key"], row["placement"], person_id)
        seen[key] = seen.get(key, 0) + 1
    return [
        f"    {event_key} / {discipline_key} / placement {placement}: {person_id} x{n}"
        for (event_key, discipline_key, placement, person_id), n in sorted(seen.items())
        if n > 1
    ]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="database/footbag.db")
    ap.add_argument("--seed-dir", default="legacy_data/event_results/seed/mvfp_full")
    ap.add_argument("--identity-rulings", default=str(IDENTITY_RULINGS),
                    help="ruled identity merges; each retired id redirects to the kept record")
    ap.add_argument("--no-backup", action="store_true")
    args = ap.parse_args()

    assert_maintainer_db_target(args.db, "08_load_mvfp_seed_full_to_sqlite.py")

    db_path = Path(args.db)
    seed_dir = Path(args.seed_dir)

    if not db_path.exists():
        raise FileNotFoundError(f"Database not found: {db_path}")

    required = [
        "seed_events.csv",
        "seed_event_disciplines.csv",
        "seed_event_results.csv",
        "seed_event_result_participants.csv",
        "seed_persons.csv",
    ]
    for name in required:
        if not (seed_dir / name).exists():
            raise FileNotFoundError(f"Missing seed file: {seed_dir / name}")

    rulings_path = Path(args.identity_rulings)
    if not rulings_path.exists():
        raise SystemExit(
            f"08 aborted: the identity rulings are missing: {rulings_path}. The file is "
            "committed at legacy_data/overrides/identity_review_queue.csv; restore it from git."
        )

    if not args.no_backup:
        backup = backup_db(db_path)
        print(f"Backup created: {backup}")

    seed_events = read_csv(seed_dir / "seed_events.csv")
    seed_disciplines = read_csv(seed_dir / "seed_event_disciplines.csv")
    seed_results = read_csv(seed_dir / "seed_event_results.csv")
    seed_participants = read_csv(seed_dir / "seed_event_result_participants.csv")
    seed_persons = read_csv(seed_dir / "seed_persons.csv")

    division_structure = read_division_structure(DIVISION_STRUCTURE)
    new_net_names = unmapped_division_names(seed_disciplines, division_structure)
    if new_net_names:
        raise SystemExit(
            f"08 aborted: {len(new_net_names)} division name(s) are not in "
            f"{DIVISION_STRUCTURE.name}, so their game, gender and class are unknown. "
            "Nothing was changed. Add each to that file (a game, a custom game name, or "
            "the reason it stays unmapped), then rerun run_pipeline.sh:\n"
            + "\n".join(f"  {n!r}" for n in new_net_names)
        )

    bad_slugs = unconverted_event_slugs(seed_events)
    if bad_slugs:
        raise SystemExit(
            f"08 aborted: {len(bad_slugs)} event(s) have no event_slug, or one that is not "
            "lowercase a to z letters, digits and single underscores. It becomes the event's "
            "permanent web address and hashtag. Nothing was changed. Correct each by hand in "
            "event_results/canonical_input/events.csv, then rebuild with "
            "./run_pipeline.sh csv_only:\n" + "\n".join(bad_slugs)
        )

    listed_twice = people_listed_twice_in_one_result(seed_participants)
    if listed_twice:
        raise SystemExit(
            f"08 aborted: {len(listed_twice)} result(s) link one person twice, so the "
            "site would credit that player twice and may lose a partner. Nothing was "
            "changed. Correct each by hand in event_results/canonical_input/, then "
            "rebuild with run_pipeline.sh csv_only:\n" + "\n".join(listed_twice)
        )

    # The persons load is an upsert, so a person_id the seed lists twice would let
    # the second row overwrite the first without a word.
    person_counts: dict[str, int] = defaultdict(int)
    for row in seed_persons:
        person_counts[row["person_id"]] += 1
    persons_twice = sorted(pid for pid, n in person_counts.items() if n > 1)
    if persons_twice:
        raise SystemExit(
            f"08 aborted: {len(persons_twice)} person_id(s) appear more than once in "
            "seed_persons.csv, so one row would silently replace the other. Nothing was "
            "changed. Rebuild the seed with run_pipeline.sh csv_only, and if the "
            "repeat survives, correct the person by hand in "
            "event_results/canonical_input/persons.csv:\n" + "\n".join(persons_twice)
        )

    ts = now_iso()
    system_user = "seed_loader"

    conn = sqlite3.connect(db_path)
    # Foreign keys are enforced for the whole reseed. It stays safe because:
    #   1. The event graph is DELETE + INSERT in child-before-parent order
    #      (participants before result entries, those before disciplines), so no
    #      event-side delete strands a referencing row.
    #   2. Canonical historical_persons are reconciled by stable-id UPSERT, never
    #      deleted-and-recreated. person_id is stable across runs, and app claims,
    #      enrichment affiliations and freestyle records all hold foreign keys to
    #      it; deleting a person just to refresh its loader-owned columns would
    #      strand those references even though the same id returns moments later.
    #      A canonical person that has dropped out of the seed is deleted only when
    #      nothing references it and it carries no hand-set value; a removed person
    #      failing either check aborts the reseed.
    #   3. The upsert binds legacy_member_id -> legacy_members for rows that carry
    #      a member id. The member seed runs before this loader in every path that
    #      invokes it, so those parent rows exist when the bind happens.
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.row_factory = sqlite3.Row

    # Every division's name, decided before anything is written: a name one event
    # would hold twice stops the load here, with nothing changed.
    game_names = {r[0]: r[1] for r in conn.execute("SELECT id, name FROM discipline_games")}
    division_names, still_clashing = generated_division_names(
        seed_disciplines, division_structure, game_names)
    if still_clashing:
        conn.close()
        raise SystemExit(
            f"08 aborted: {len(still_clashing)} event(s) would hold two divisions under one "
            "generated name. Nothing was changed. Resolve each at its source: a duplicate is "
            "quarantined or merged, a different contest gets a name_qualifier in "
            f"{DIVISION_STRUCTURE.name}. Then rerun run_pipeline.sh:\n"
            + "\n".join(f"  {c}" for c in still_clashing)
        )

    # This loader is a canonical reseed scoped to the rows it owns, so it re-runs
    # safely against a populated database. It owns: events it created
    # (created_by = 'seed_loader'), their disciplines / result entries /
    # participants and per-event hashtag tags, and the canonical historical_persons
    # (source_scope 'CANONICAL' or unset; loader 09 owns source_scope
    # 'PROVISIONAL'). Everything app-managed is left intact: app-created events,
    # registrations, event_organizers, event_results_uploads, and PROVISIONAL
    # persons. The strict (no-cascade) foreign keys force a child-before-parent
    # delete order for the event graph and a stable-id upsert for canonical
    # persons, so downstream references to a persisting person are never stranded.

    try:
        # ------------------------------------------------------------------
        # Ownership guard. A canonical (seed_loader) event must never carry
        # app-managed child rows. If one does, stop rather than delete the event
        # or strand/destroy app data — this makes the ownership boundary explicit.
        # ------------------------------------------------------------------
        for child in ("registrations", "event_organizers", "event_results_uploads"):
            offending = conn.execute(
                f"SELECT event_id FROM {child} WHERE event_id IN "
                "(SELECT id FROM events WHERE created_by = ?) LIMIT 1",
                (system_user,),
            ).fetchone()
            if offending:
                raise SystemExit(
                    f"08 aborted: app-managed {child} row references canonical event "
                    f"{offending[0]!r} (created_by='{system_user}'). Canonical events "
                    "must not carry app-managed rows."
                )

        # registration_discipline_selections is keyed by discipline_id, not
        # event_id, so the loop above cannot see it. An app registration must
        # never select a canonical event's discipline; if one does, stop before
        # any delete rather than FK-fail on the discipline delete or destroy an
        # app-managed selection row.
        offending = conn.execute(
            "SELECT discipline_id FROM registration_discipline_selections "
            "WHERE discipline_id IN (SELECT id FROM event_disciplines WHERE event_id IN "
            "(SELECT id FROM events WHERE created_by = ?)) LIMIT 1",
            (system_user,),
        ).fetchone()
        if offending:
            raise SystemExit(
                "08 aborted: app-managed registration_discipline_selections row "
                f"references canonical discipline {offending[0]!r} (event "
                f"created_by='{system_user}'). Canonical disciplines must not carry "
                "app-managed registration selections."
            )

        # ------------------------------------------------------------------
        # Clear only this loader's canonical rows, children before parents, and
        # scoped to seed_loader events. registrations, event_organizers and
        # event_results_uploads are never touched.
        # ------------------------------------------------------------------
        print("Deleting this loader's canonical event/result data (scoped)...")
        canon_events = "(SELECT id FROM events WHERE created_by = ?)"
        canon_entries = (
            "(SELECT id FROM event_result_entries WHERE event_id IN "
            "(SELECT id FROM events WHERE created_by = ?))"
        )
        # Capture the canonical events' hashtag tags before the event rows go;
        # events reference tags, so the tag rows can only be removed afterward.
        canon_tag_ids = [
            r[0]
            for r in conn.execute(
                "SELECT hashtag_tag_id FROM events WHERE created_by = ?", (system_user,)
            )
        ]
        deleted: dict[str, int] = {}
        deleted["event_result_entry_participants"] = conn.execute(
            "DELETE FROM event_result_entry_participants WHERE result_entry_id IN "
            f"{canon_entries}",
            (system_user,),
        ).rowcount
        deleted["event_result_entries"] = conn.execute(
            f"DELETE FROM event_result_entries WHERE event_id IN {canon_events}",
            (system_user,),
        ).rowcount
        deleted["event_disciplines"] = conn.execute(
            f"DELETE FROM event_disciplines WHERE event_id IN {canon_events}",
            (system_user,),
        ).rowcount
        deleted["events"] = conn.execute(
            "DELETE FROM events WHERE created_by = ?", (system_user,)
        ).rowcount
        # Cleared before the removed-person guard below, so a kept record that is
        # itself merged later is not held in place by its own old redirect.
        deleted["historical_person_redirects"] = conn.execute(
            "DELETE FROM historical_person_redirects"
        ).rowcount
        # An event hashtag that media or a gallery already carries survives the
        # rebuild as a plain hashtag, so that content keeps it; the event that
        # still owns the name adopts the row again below. Only unused rows go.
        deleted["tags"] = 0
        kept_in_use = 0
        if canon_tag_ids:
            placeholders = ",".join("?" * len(canon_tag_ids))
            conn.execute(
                f"DELETE FROM tag_stats WHERE tag_id IN ({placeholders})", canon_tag_ids
            )
            in_use = (
                "id IN (SELECT tag_id FROM media_tags UNION SELECT tag_id FROM member_gallery_tags "
                "UNION SELECT tag_id FROM member_gallery_exclude_tags)"
            )
            kept_in_use = conn.execute(
                f"UPDATE tags SET is_standard = 0, standard_type = NULL "
                f"WHERE id IN ({placeholders}) AND {in_use}",
                canon_tag_ids,
            ).rowcount
            deleted["tags"] = conn.execute(
                f"DELETE FROM tags WHERE id IN ({placeholders}) AND NOT {in_use}",
                canon_tag_ids,
            ).rowcount
        print("  scoped delete row counts:")
        for table_name, n in deleted.items():
            print(f"    {table_name}: {n:,}")
        print(f"  event hashtags kept because content carries them: {kept_in_use:,}")

        # ------------------------------------------------------------------
        # Reconcile canonical historical_persons by stable-id upsert plus a
        # guarded reconciling delete. There is no blanket wipe-and-reinsert of
        # the canonical population: rows are matched and updated by stable
        # person_id. Rows the incoming seed no longer carries ARE deleted, but
        # only after the two guards below prove that nothing outside this loader
        # still references them and that they carry no hand-set value; either one
        # aborts the whole load instead. See the reseed-safety note at the top of
        # main() for why stranding an app / enrichment / freestyle / net-team
        # reference to a stable person_id is the outcome that must never happen.
        # ------------------------------------------------------------------
        fx_person_id = stable_id("person", "footbag-hacky")
        seed_person_ids = {
            (r.get("person_id") or "").strip()
            for r in seed_persons
            if (r.get("person_id") or "").strip()
        }
        # The Footbag Hacky sentinel is a loader-owned canonical person created
        # further below, not carried in seed_persons; count it as incoming so a
        # re-run never treats it as removed.
        incoming_canonical_ids = seed_person_ids | {fx_person_id}

        # Ownership is read from the row, never inferred. A scope this loader does
        # not recognise stops the load: silently claiming an unlabelled row is what
        # made unresolved placeholders look like vanished identities and deadlocked
        # the reseed against a guard meant to protect real people.
        existing_by_scope: dict[str, set[str]] = {}
        unlabelled: list[str] = []
        for pid, scope in conn.execute(
            "SELECT person_id, source_scope FROM historical_persons"
        ):
            if scope is None or not str(scope).strip():
                unlabelled.append(pid)
            elif scope in KNOWN_SCOPES:
                existing_by_scope.setdefault(scope, set()).add(pid)
            else:
                unlabelled.append(pid)
        if unlabelled:
            shown = "\n".join(f"    {pid}" for pid in sorted(unlabelled)[:20])
            more = "" if len(unlabelled) <= 20 else f"\n    ... and {len(unlabelled) - 20} more"
            raise SystemExit(
                f"08 aborted: {len(unlabelled)} historical_persons row(s) carry no "
                "recognised source_scope, so this loader cannot tell whether it owns "
                "them. Ownership decides whether a row vanishing from the seed is a "
                "lost identity or a resolved placeholder, and guessing it is the bug "
                "this check exists to prevent. Run "
                "tools/backfill_unresolved_stub_scope.py to label the rows it can "
                "positively identify, and resolve the rest by hand:\n" + shown + more
            )

        removed_canonical = existing_by_scope.get(CANONICAL, set()) - incoming_canonical_ids
        removed_stubs = existing_by_scope.get(UNRESOLVED_STUB, set()) - incoming_canonical_ids

        referencers = historical_person_referencers(conn)

        # Guard: refuse to delete a removed canonical person that any table
        # loader 08 does not own still references. Referencers come from the live
        # schema so a new foreign-key child is covered without touching this code.
        blocked = references_to_removed_persons(conn, referencers, removed_canonical)
        if blocked:
            report = []
            for pid in sorted(blocked):
                for table, column, n in blocked[pid]:
                    owner = HISTORICAL_PERSON_REFERENCE_OWNERS.get(table, "unknown owner")
                    report.append(f"    {pid}  <- {table}.{column}  x{n:,}  ({owner})")
            raise SystemExit(
                f"08 aborted: {len(blocked)} canonical person(s) absent from the seed "
                "are still referenced by tables loader 08 does not own. Deleting them "
                "would orphan those rows, so the reseed refuses. Reconcile the seed to "
                "keep these persons, or clear the references through their owning "
                "loader / patch toolchain first:\n" + "\n".join(report)
            )

        # A stub leaving the seed means its display name finally resolved, which is
        # the pipeline working rather than data going missing, so it retires here.
        # A stub another table still references cannot: a placeholder reached a
        # surface that treats it as a real identity.
        stub_refs = references_to_removed_persons(conn, referencers, removed_stubs)
        stranding = []
        for pid in sorted(stub_refs):
            for table, column, n in stub_refs[pid]:
                owner = HISTORICAL_PERSON_REFERENCE_OWNERS.get(table, "unknown owner")
                stranding.append(f"    {pid}  <- {table}.{column}  x{n:,}  ({owner})")
        if stranding:
            raise SystemExit(
                f"08 aborted: {len(stranding)} resolved stub person(s) are referenced by "
                "tables loader 08 does not own, so retiring them here would strand "
                "those rows. A stub reaching such a surface means a placeholder was "
                "treated as a real identity somewhere upstream; fix that rather than "
                "deleting the reference:\n" + "\n".join(stranding)
            )

        removed_ids = removed_canonical | removed_stubs

        # Guard: refuse to delete a removed canonical person that carries a
        # hand-set value. No seed file holds these columns, so the delete would
        # drop the value with nothing recording it and a later reseed would return
        # the person without it. The deceased flag is the one that reaches members:
        # it is what closes a historical record to self-claiming, so losing it
        # re-opens a record an administrator deliberately closed.
        carrying = administrator_values_on_removed_persons(conn, removed_ids)
        if carrying:
            report = []
            for pid in sorted(carrying):
                person_name, carried = carrying[pid]
                values = ", ".join(f"{column}={value!r}" for column, value in carried)
                report.append(f"    {pid}  {person_name}  <- {values}")
            raise SystemExit(
                f"08 aborted: {len(carrying)} canonical person(s) absent from the seed "
                "carry hand-set values this loader cannot reproduce. Deleting them "
                "would drop those values with nothing recording them, so the reseed "
                "refuses. Restore these persons to the seed, or clear the values "
                "deliberately first:\n" + "\n".join(report)
            )

        # Pre-upsert id set (any scope) so an insert can be told from an in-place
        # update for honest reporting.
        all_existing_ids = {
            r[0] for r in conn.execute("SELECT person_id FROM historical_persons")
        }

        # Both guards abort above, so every remaining removed id is unreferenced,
        # carries no hand-set value, and is safe to delete.
        removed_unreferenced = sorted(removed_ids)
        persons_removed = 0
        if removed_unreferenced:
            conn.execute("CREATE TEMP TABLE _reseed_removed_ids (person_id TEXT PRIMARY KEY)")
            try:
                conn.executemany(
                    "INSERT OR IGNORE INTO _reseed_removed_ids VALUES (?)",
                    [(pid,) for pid in removed_unreferenced],
                )
                persons_removed = conn.execute(
                    "DELETE FROM historical_persons WHERE person_id IN "
                    "(SELECT person_id FROM _reseed_removed_ids)"
                ).rowcount
            finally:
                conn.execute("DROP TABLE _reseed_removed_ids")

        # ------------------------------------------------------------------
        # Upsert historical persons by stable person_id. DO UPDATE refreshes only
        # the loader-owned columns; aliases, is_deceased, notes and source
        # (written by enrichment / curation / identity patches) are never touched
        # on a row that already exists.
        # ------------------------------------------------------------------
        print("Reconciling historical persons (stable-id upsert)...")
        update_clause = ",\n              ".join(
            f"{col} = excluded.{col}" for col in SEED_PERSON_OWNED_COLUMNS
        )
        upsert_sql = f"""
            INSERT INTO historical_persons (
              person_id,
              person_name,
              legacy_member_id,
              country,
              first_year,
              last_year,
              bap_member,
              bap_nickname,
              bap_induction_year,
              hof_member,
              hof_induction_year,
              freestyle_sequences,
              freestyle_max_add,
              freestyle_unique_tricks,
              freestyle_diversity_ratio,
              signature_trick_1,
              signature_trick_2,
              signature_trick_3,
              source_scope
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(person_id) DO UPDATE SET
              {update_clause}
        """
        persons_inserted = 0
        persons_updated = 0
        for row in seed_persons:
            pid = row.get("person_id", "").strip() or None
            conn.execute(
                upsert_sql,
                (
                    pid,
                    row.get("person_name", "").strip() or None,
                    (row.get("member_id") or row.get("ifpa_member_id", "")).strip() or None,
                    row.get("country", "").strip() or None,
                    int(row["first_year"]) if row.get("first_year", "").strip() else None,
                    int(row["last_year"]) if row.get("last_year", "").strip() else None,
                    parse_bool_col(row.get("bap_member", "")),
                    row.get("bap_nickname", "").strip() or None,
                    int(row["bap_induction_year"]) if row.get("bap_induction_year", "").strip() else None,
                    parse_bool_col(row.get("hof_member", "")),
                    int(row["hof_induction_year"]) if row.get("hof_induction_year", "").strip() else None,
                    int(row["freestyle_sequences"]) if row.get("freestyle_sequences", "").strip() else None,
                    float(row["freestyle_max_add"]) if row.get("freestyle_max_add", "").strip() else None,
                    int(row["freestyle_unique_tricks"]) if row.get("freestyle_unique_tricks", "").strip() else None,
                    float(row["freestyle_diversity_ratio"]) if row.get("freestyle_diversity_ratio", "").strip() else None,
                    row.get("signature_trick_1", "").strip() or None,
                    row.get("signature_trick_2", "").strip() or None,
                    row.get("signature_trick_3", "").strip() or None,
                    row.get("source_scope", "").strip() or None,
                ),
            )
            if pid in all_existing_ids:
                persons_updated += 1
            else:
                persons_inserted += 1

        print(
            f"  historical_persons: {persons_inserted:,} inserted, "
            f"{persons_updated:,} updated in place, "
            f"{persons_removed:,} removed (unreferenced)"
        )

        scopes = dict(conn.execute("SELECT person_id, source_scope FROM historical_persons"))
        redirects, no_target = merged_person_redirects(
            read_csv(rulings_path), set(scopes),
            {pid for pid, scope in scopes.items() if scope == CANONICAL},
        )
        conn.executemany(
            "INSERT INTO historical_person_redirects (retired_person_id, person_id) VALUES (?, ?)",
            sorted(redirects.items()),
        )
        print(
            f"  historical_person_redirects: {len(redirects):,} inserted, "
            f"{len(no_target):,} skipped (the ruling leads to no canonical record)"
        )
        for line in no_target[:20]:
            print(f"    skipped {line}")

        # ------------------------------------------------------------------
        # Insert events + tags
        # ------------------------------------------------------------------
        print("Loading events...")
        event_id_map: dict[str, str] = {}
        # Another entity's hashtag, or a retired one, is never reused. A plain
        # hashtag of the same name (curated media tagged before the event loaded,
        # or this loader's own row kept above) is adopted as the event's.
        taken = {t for (t,) in conn.execute(
            "SELECT tag_normalized FROM tags WHERE is_standard = 1 OR retired_at IS NOT NULL")}
        adoptable = dict(conn.execute(
            "SELECT tag_normalized, id FROM tags WHERE is_standard = 0 AND retired_at IS NULL"))
        hashtags = event_hashtags(seed_events, taken)
        adopted = 0

        for row in seed_events:
            event_key = row["event_key"].strip()
            event_id = event_key
            event_id_map[event_key] = event_id

            hashtag = hashtags[event_key]
            tag_normalized = hashtag.lower()
            tag_id = stable_id("tag", event_key)
            title = row.get("event_name", "").strip()
            start_date, end_date = event_dates(row)
            city = row.get("city", "").strip()
            region = (row.get("region") or "").strip() or None
            country = row.get("country", "").strip() or "Unknown"
            status, registration_status = map_event_status(
                row.get("status", ""),
                start_date,
                end_date,
            )

            if tag_normalized in adoptable:
                tag_id = adoptable[tag_normalized]
                conn.execute(
                    """
                    UPDATE tags SET is_standard = 1, standard_type = 'event', tag_display = ?,
                      updated_at = ?, updated_by = ?, version = version + 1
                    WHERE id = ?
                    """,
                    (hashtag, ts, system_user, tag_id),
                )
                adopted += 1
            else:
                conn.execute(
                    """
                    INSERT INTO tags (
                      id, created_at, created_by, updated_at, updated_by, version,
                      tag_normalized, tag_display, is_standard, standard_type
                    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1, 'event')
                    """,
                    (tag_id, ts, system_user, ts, system_user, tag_normalized, hashtag),
                )

            conn.execute(
                """
                INSERT INTO events (
                  id, created_at, created_by, updated_at, updated_by, version,
                  title, description, start_date, end_date, city, region, country,
                  external_url, external_url_validated_at,
                  registration_deadline,
                  is_attendee_registration_open, is_tshirt_size_collected,
                  status, registration_status,
                  sanction_status, sanction_requested_at, sanction_requested_by_member_id,
                  sanction_justification, sanction_decided_at, sanction_decided_by_member_id,
                  sanction_decision_reason,
                  payment_enabled,
                  currency, competitor_fee_cents, attendee_fee_cents,
                  hashtag_tag_id
                ) VALUES (
                  ?, ?, ?, ?, ?, 1,
                  ?, '', ?, ?, ?, ?, ?,
                  NULL, NULL,
                  NULL,
                  0, 0,
                  ?, ?,
                  'none', NULL, NULL,
                  NULL, NULL, NULL,
                  NULL,
                  0,
                  'USD', NULL, NULL,
                  ?
                )
                """,
                (
                    event_id, ts, system_user, ts, system_user,
                    title, start_date, end_date, city, region, country,
                    status, registration_status,
                    tag_id,
                ),
            )
        print(f"  event hashtags adopted from existing plain hashtags: {adopted:,}")

        # ------------------------------------------------------------------
        # Insert disciplines
        # ------------------------------------------------------------------
        print("Loading event disciplines...")
        discipline_id_map: dict[tuple[str, str], str] = {}
        # Divisions the division structure withholds (a team contest not yet mapped
        # to its parts): left out whole, with their places and players, rather than
        # loaded under an entry size they never had.
        withheld: set[tuple[str, str]] = set()

        for row in seed_disciplines:
            event_key = row["event_key"].strip()
            event_id = event_id_map[event_key]
            discipline_key = row["discipline_key"].strip()
            discipline_id = f"disc_{event_key}_{discipline_key}"

            name = row.get("discipline_name", "").strip()
            category_key = (row.get("discipline_category") or "").strip()
            structured = division_structure.get((category_key, name))
            if structured is not None and structured["withhold"]:
                withheld.add((event_key, discipline_key))
                continue
            discipline_id_map[(event_key, discipline_key)] = discipline_id
            # An aggregate standing over several sports carries no sport family; a
            # contested discipline always carries one.
            is_aggregate = 1 if (row.get("is_aggregate_standing") or "").strip() == "1" else 0
            discipline_category = (row.get("discipline_category") or "").strip() or None
            if discipline_category is None and not is_aggregate:
                raise SystemExit(
                    f"ERROR: discipline {discipline_id} ({name!r}) is a contested row with no "
                    "discipline_category. Correct it by hand in "
                    "event_results/canonical_input/event_disciplines.csv and rebuild with "
                    "./run_pipeline.sh csv_only."
                )
            team_type = normalize_team_type(row.get("team_type", ""), name)
            # A contested division whose name names a team contest must carry the
            # team entry size from its source; an aggregate standing such as a
            # nation's "Team Points" ranks over several contests and is no team.
            if (category_key in STRUCTURED_CATEGORIES and not is_aggregate
                    and names_team_contest(name) and team_type != "team"):
                raise SystemExit(
                    f"ERROR: discipline {discipline_id} ({name!r}) is a team contest tagged "
                    f"{team_type!r}. Tag it team by hand in "
                    "event_results/canonical_input/event_disciplines.csv, or withhold it "
                    "in legacy_data/inputs/division_structure.csv, and rebuild with "
                    "./run_pipeline.sh csv_only."
                )
            parts = (structured if structured is not None
                     else dict.fromkeys(("game_id", "custom_game_name",
                                         "gender_eligibility", "division_class")))

            sort_order_raw = (row.get("sort_order") or "").strip()
            try:
                sort_order = int(sort_order_raw)
            except ValueError:
                sort_order = 0

            conn.execute(
                """
                INSERT INTO event_disciplines (
                  id, created_at, created_by, updated_at, updated_by, version,
                  event_id, name, discipline_category, team_type, sort_order,
                  is_aggregate_standing,
                  game_id, custom_game_name, gender_eligibility, division_class
                ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    discipline_id, ts, system_user, ts, system_user,
                    event_id, division_names[(event_key, discipline_key)],
                    discipline_category, team_type, sort_order,
                    is_aggregate,
                    parts["game_id"], parts["custom_game_name"],
                    parts["gender_eligibility"], parts["division_class"],
                ),
            )

        # ------------------------------------------------------------------
        # Insert result entries
        # ------------------------------------------------------------------
        print("Loading event result entries...")
        result_id_map: dict[tuple[str, str, str], str] = {}
        # Seed rows this loader could not ingest, by reason. The seed is built
        # from canonical output that has passed QC, so any count here is history
        # that would not load; the run stops on it rather than report success.
        unloaded: dict[str, list[str]] = defaultdict(list)
        # Each place's entry, kept so a doubles team tied at that place can be given
        # an entry of its own at the same place: a tie is one entry per team, the
        # shape an uploaded results file stores, never one entry of four players.
        result_meta: dict[str, tuple] = {}
        tied_entry_orders: dict[str, int] = {}

        for row in seed_results:
            event_key = row["event_key"].strip()
            discipline_key = row["discipline_key"].strip()
            placement = row["placement"].strip()
            if (event_key, discipline_key) in withheld:
                continue

            event_id = event_id_map[event_key]
            discipline_id = discipline_id_map.get((event_key, discipline_key))
            result_id = f"result_{event_key}_{discipline_key}_{placement}"

            try:
                placement_int = int(placement)
            except ValueError:
                unloaded["result_placement_not_a_number"].append(result_id)
                continue
            # Recorded only once the result is inserted, so no participant is
            # loaded against a result that does not exist.
            result_id_map[(event_key, discipline_key, placement)] = result_id

            score_text = (row.get("score_text") or "").strip() or None
            result_meta[result_id] = (event_id, discipline_id, placement_int, score_text)

            conn.execute(
                """
                INSERT INTO event_result_entries (
                  id, created_at, created_by, updated_at, updated_by, version,
                  event_id, discipline_id, results_upload_id, placement, score_text
                ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
                """,
                (
                    result_id, ts, system_user, ts, system_user,
                    event_id, discipline_id, placement_int, score_text,
                ),
            )

        # ------------------------------------------------------------------
        # Insert result participants
        # ------------------------------------------------------------------
        print("Loading event result participants...")

        for row in seed_participants:
            event_key = row["event_key"].strip()
            discipline_key = row["discipline_key"].strip()
            placement = row["placement"].strip()

            if (event_key, discipline_key) in withheld:
                continue
            slot = f"{event_key}/{discipline_key}/{placement}"
            result_id = result_id_map.get((event_key, discipline_key, placement))
            if not result_id:
                unloaded["participant_without_result"].append(slot)
                continue

            participant_order_raw = row["participant_order"].strip()
            try:
                participant_order = int(participant_order_raw)
            except ValueError:
                unloaded["participant_order_not_a_number"].append(slot)
                continue

            display_name = row.get("display_name", "").strip()
            if not display_name:
                unloaded["participant_without_name"].append(slot)
                continue

            historical_person_id = row.get("person_id", "").strip() or None

            participant_id = (
                f"participant_{event_key}_{discipline_key}_{placement}_{participant_order}"
            )

            tied = TIED_TEAM_RE.search(row.get("notes") or "")
            if tied:
                tied_id = f"{result_id}_tie{tied.group(1)}"
                if tied_id not in tied_entry_orders:
                    event_id_t, discipline_id_t, placement_t, score_t = result_meta[result_id]
                    conn.execute(
                        """
                        INSERT INTO event_result_entries (
                          id, created_at, created_by, updated_at, updated_by, version,
                          event_id, discipline_id, results_upload_id, placement, score_text
                        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
                        """,
                        (tied_id, ts, system_user, ts, system_user,
                         event_id_t, discipline_id_t, placement_t, score_t),
                    )
                    tied_entry_orders[tied_id] = 0
                tied_entry_orders[tied_id] += 1
                result_id, participant_order = tied_id, tied_entry_orders[tied_id]

            conn.execute(
                """
                INSERT INTO event_result_entry_participants (
                  id, created_at, created_by, updated_at, updated_by, version,
                  result_entry_id, participant_order, member_id, display_name,
                  historical_person_id
                ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
                """,
                (
                    participant_id, ts, system_user, ts, system_user,
                    result_id, participant_order, display_name,
                    historical_person_id,
                ),
            )

        refuse_unloaded(unloaded)
        if withheld:
            print(f"  divisions withheld until they are mapped: {len(withheld):,} "
                  f"(see the withhold column of {DIVISION_STRUCTURE.name})")

        # ------------------------------------------------------------------
        # Permanent showcase event and its Hall-of-Fame persona. This is the
        # only surface that ties the Footbag Hacky system account (the account
        # that owns curated media) to a visible event, result, and historical
        # person record, so it loads in every environment, production included.
        # The historical-person row seeded here is what lets that system
        # member's historical_person_id link resolve instead of dangling. Do
        # not gate this behind a flag and do not delete it as test data.
        # ------------------------------------------------------------------
        print("Seeding showcase event + Footbag Hacky historical person...")

        fx_event_key   = "event_2025_beaver_open"
        fx_tag_id      = stable_id("tag", fx_event_key)
        fx_tag         = "#event_2025_beaver_open"
        fx_disc_key    = "bring_back_the_hack"
        fx_disc_id     = f"disc_{fx_event_key}_{fx_disc_key}"
        fx_result_id   = f"result_{fx_event_key}_{fx_disc_key}_1"
        fx_part_id     = f"participant_{fx_event_key}_{fx_disc_key}_1_1"

        conn.execute(
            """
            INSERT OR IGNORE INTO tags (
              id, created_at, created_by, updated_at, updated_by, version,
              tag_normalized, tag_display, is_standard, standard_type
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1, 'event')
            """,
            (fx_tag_id, ts, system_user, ts, system_user, fx_tag, fx_tag),
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO events (
              id, created_at, created_by, updated_at, updated_by, version,
              title, description, start_date, end_date, city, region, country,
              external_url, external_url_validated_at,
              registration_deadline,
              is_attendee_registration_open, is_tshirt_size_collected,
              status, registration_status,
              sanction_status, sanction_requested_at, sanction_requested_by_member_id,
              sanction_justification, sanction_decided_at, sanction_decided_by_member_id,
              sanction_decision_reason,
              payment_enabled,
              currency, competitor_fee_cents, attendee_fee_cents,
              hashtag_tag_id
            ) VALUES (
              ?, ?, ?, ?, ?, 1,
              ?, '', ?, ?, ?, ?, ?,
              NULL, NULL, NULL, 0, 0,
              ?, ?,
              'none', NULL, NULL, NULL, NULL, NULL, NULL,
              0, 'USD', NULL, NULL,
              ?
            )
            """,
            (
                fx_event_key, ts, system_user, ts, system_user,
                "45th Annual Moonin' and Noonin' Beaver Open", "2025-08-30", "2025-09-01",
                "Eugene", "Oregon", "United States",
                "completed", "closed",
                fx_tag_id,
            ),
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO event_disciplines (
              id, created_at, created_by, updated_at, updated_by, version,
              event_id, name, discipline_category, team_type, sort_order
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
            """,
            (
                fx_disc_id, ts, system_user, ts, system_user,
                fx_event_key, "Most Fun", "freestyle", "singles", 1,
            ),
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO event_result_entries (
              id, created_at, created_by, updated_at, updated_by, version,
              event_id, discipline_id, results_upload_id, placement, score_text
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
            """,
            (
                fx_result_id, ts, system_user, ts, system_user,
                fx_event_key, fx_disc_id, 1, "#BringBackTheHack",
            ),
        )
        fx_person_id  = stable_id("person", "footbag-hacky")

        # Historical person record for Footbag Hacky. source_scope
        # CANONICAL marks it as a real results-derived person, so it is searchable
        # and counted like any other competitor and the system member's
        # historical_person_id FK resolves to it.
        conn.execute(
            """
            INSERT OR IGNORE INTO historical_persons (
              person_id, person_name, country, source_scope,
              bap_member, hof_member, hof_induction_year
            ) VALUES (?, ?, ?, 'CANONICAL', 0, 0, NULL)
            """,
            (fx_person_id, "Footbag Hacky", "New Zealand"),
        )

        # Link the result participant to the historical person. member_id stays
        # NULL: the Footbag Hacky system account is bootstrapped at registration,
        # not during seed load, so there is no members row to reference here, and
        # the historical_person_id link already carries the association.
        conn.execute(
            """
            INSERT OR IGNORE INTO event_result_entry_participants (
              id, created_at, created_by, updated_at, updated_by, version,
              result_entry_id, participant_order, member_id, display_name,
              historical_person_id
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
            """,
            (
                fx_part_id, ts, system_user, ts, system_user,
                fx_result_id, 1, None, "Footbag Hacky", fx_person_id,
            ),
        )

        counted = count_person_totals(conn)
        print(f"  event and result totals counted for {counted:,} historical persons")

        # Every seed event's stored dates are what the seed supplied, checked over
        # the whole loaded table before anything is committed.
        loaded = {
            r[0]: (r[1], r[2])
            for r in conn.execute("SELECT id, start_date, end_date FROM events WHERE created_by = ?",
                                  (system_user,))
        }
        bad = fabricated_event_dates(seed_events, loaded)
        if bad:
            raise SystemExit(
                f"08 aborted: {len(bad)} event(s) stored with dates the seed did not supply, "
                f"for example {bad[:5]}. An undated event is stored as its bare year; nothing "
                "was committed.")

        conn.execute("PRAGMA foreign_keys = ON;")
        conn.commit()

        print("\nDatabase row counts:")
        for table in [
            "historical_persons",
            "tags",
            "events",
            "event_disciplines",
            "event_result_entries",
            "event_result_entry_participants",
        ]:
            count = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            print(f"  {table}: {count:,}")

        print("\nDone.")
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


if __name__ == "__main__":
    main()
