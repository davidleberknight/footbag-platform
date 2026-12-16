"""
test_publish_legacy_repo_data.py
================================

Pins the legacy publish step: from the vetted export CSVs alone it writes the
finished member CSV, the vote tallies and its report into the private checkout,
and nothing anywhere else, and it refuses with nothing written when an input is
missing or unsafe, when the cutover date is not given, or when a member's tier
standing is not covered by a derived flag.

Each test builds a throwaway private checkout holding a small synthetic export
and points the script at it. Nothing here reads the real export, the real
private repository, the curated name-encoding record or the network.

Run from repo root:
    python -m pytest legacy_data/tests/test_publish_legacy_repo_data.py -v
"""
from __future__ import annotations

import csv
import importlib.util
import io
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "legacy_data" / "scripts" / "publish_legacy_repo_data.py"
spec = importlib.util.spec_from_file_location("publish_legacy_repo_data", str(SCRIPT))
pub = importlib.util.module_from_spec(spec)
sys.modules["publish_legacy_repo_data"] = pub
spec.loader.exec_module(pub)

CUTOVER = "2020-01-01"
CUTOVER_EPOCH = 1577836800
MEMBER_COLUMNS = ["MemberID", "MemberValid", "MemberFirstName", "MemberFirstNameUnicode",
                  "MemberLastName", "MemberLastNameUnicode", "MemberAlias",
                  "MemberIFPAExpiration", "MemberIFPAExpiration2"]


def _csv(path: Path, header: list[str], rows: list[list[str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, lineterminator="\n")
        w.writerow(header)
        w.writerows(rows)


def _member(mid, valid="1", exp1="0", exp2="0"):
    return [mid, valid, "Ann", "Ann", "Lee", "Lee", f"a{mid}", exp1, exp2]


ISSUE_COLUMNS = (["IssueID", "IssueElectionID", "IssueQuestion"]
                 + [f"IssueAnswer{i}" for i in range(1, 11)]
                 + [f"IssueTally{i}" for i in range(1, 11)])
# A ballot's member id, distinctive enough that finding it in any output means
# a ballot-level row escaped.
BALLOT_MEMBER = "88231"
ELECTION_COLUMNS = ["ElectionID", "ElectionTitle", "ElectionDeadline"]


def _issue(issue_id, election, question, answers):
    """One ifpa_issues row; `answers` maps an answer index to (text, stored tally)."""
    return ([issue_id, election, question]
            + [answers.get(i, ("", ""))[0] for i in range(1, 11)]
            + [answers.get(i, ("", "0"))[1] for i in range(1, 11)])


@pytest.fixture
def tree(tmp_path, monkeypatch):
    """A private checkout with a complete small export."""
    private = tmp_path / "private"
    ex = private / "legacy-export"
    _csv(ex / "members/members.csv", MEMBER_COLUMNS, [
        _member("11985"), _member("20", exp1="-1"),
        _member("30", exp1=str(CUTOVER_EPOCH + 86400)),   # annual, still valid at cutover
        _member("40", exp1=str(CUTOVER_EPOCH - 86400)),   # annual, lapsed before cutover
        _member("50", valid="0")])
    _csv(ex / "members-admin/admins.csv", ["AdminID", "AdminValid"],
         [["20", "1"], ["30", "0"], ["", "1"]])
    _csv(ex / "groups/ifpa_committee_members.csv", ["CommitteeID", "CommitteeMemberID"],
         [["1", "11985"], ["1", "20"], ["7", "30"]])
    _csv(ex / "ifpa/ifpa_issues.csv", ISSUE_COLUMNS, [
        _issue("2", "E1", "Q2", {1: ("Yes", "2"), 2: ("No", "1")}),
        _issue("3", "E1", "Q3", {1: ("Maybe", "1")}),
        _issue("10", "E2", "Q10", {1: ("A", "1"), 2: ("B", "0"), 3: ("C", "4")})])
    _csv(ex / "ifpa/ifpa_issue_votes.csv", ["VoteIssueID", "VoteMemberID", "VoteIndex"],
         [["2", BALLOT_MEMBER, "1"], ["2", "77001", "1"], ["2", "77002", "2"],
          ["3", "77003", "1"],
          ["10", "77004", "1"], ["10", "77005", "1"], ["10", "77006", "1"],
          ["10", "77007", "2"], ["10", "77008", "0"], ["10", "77009", "0"]])
    _csv(private / "private_data/vote_result_options.csv",
         ["vote_id", "position", "option", "count"],
         [["E1", "Q2", "Yes", "2"], ["E1", "Q3", "Maybe", "4"]])
    # Both elections closed long before the ifpa dump below, so the export
    # holds their final ballots and the closed-election guard has nothing to say.
    _csv(ex / "ifpa/ifpa_elections.csv", ELECTION_COLUMNS,
         [["E1", "Board vote", "1500000000"], ["E2", "Rules vote", "1600000000"]])
    (ex / "REFRESH_MANIFEST.tsv").write_text(
        "original_head\tx\nlive_head\tx\n"
        "source\tsha256\tbytes\tdialect\tdump_completed\n"
        "members/backups/latest.sql\th\t1\tmariadb\t2026-05-29 15:46:52\n"
        "ifpa/backups/latest.sql\th\t1\tmariadb\t2026-05-29 15:47:01;2026-05-29 15:47:00\n",
        encoding="utf-8")
    monkeypatch.setattr(pub, "load_member_name_encodings", lambda: {})
    monkeypatch.setattr(pub, "PRIVATE", private)
    return private


def _members(private_files, private):
    text = private_files[private / "legacy-publish" / "legacy_members.csv"]
    return {r["legacy_member_id"]: r for r in csv.DictReader(io.StringIO(text))}


def _all_files(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in sorted(root.rglob("*")) if p.is_file()}


def test_publish_writes_only_its_own_folder_in_the_private_checkout(tree):
    # The site capture is finished, so nothing reads a crawl input any more. A
    # file written outside legacy-publish would rewrite the custody records or
    # land in the public checkout, where nothing reviews it.
    private = tree
    written = pub.build(private, CUTOVER)
    assert sorted(p.relative_to(private).as_posix() for p in written) == [
        "legacy-publish/PUBLISH_REPORT.md",
        "legacy-publish/PUBLISH_STAMP.tsv",
        "legacy-publish/README.md",
        "legacy-publish/legacy_members.csv",
        "legacy-publish/legacy_members_encoding_problems.csv",
        "legacy-publish/vote-tallies/ifpa_issue_vote_tallies.csv",
        "legacy-publish/vote-tallies/tally_reconciliation.csv",
    ]


def test_member_tier_flags_are_measured_at_the_given_cutover_date(tree):
    # Measured at the run day instead, the lapsed member would be granted and the
    # valid one dropped, silently, at claim.
    private = tree
    priv = pub.build(private, CUTOVER)
    rows = _members(priv, private)
    assert rows["30"]["legacy_tier1_annual_active_at_cutover"] == "1"
    assert rows["40"]["legacy_tier1_annual_active_at_cutover"] == "0"
    assert rows["20"]["legacy_ever_paid_tier1_lifetime"] == "1"


@pytest.mark.parametrize("date", [None, "", "2026-13-01"])
def test_a_missing_or_malformed_cutover_date_refuses(tree, date):
    # A defaulted date makes the published standing depend on the day it ran.
    private = tree
    with pytest.raises(pub.Refused, match="cutover-date"):
        pub.build(private, date)


def test_admin_flag_is_set_from_valid_admin_rows(tree):
    # A wrong admin flag hands or withholds legacy admin standing on the import.
    private = tree
    rows = _members(pub.build(private, CUTOVER), private)
    assert {m: r["legacy_is_admin"] for m, r in rows.items()} == {
        "11985": "0", "20": "1", "30": "0", "40": "0", "50": "0"}


def test_admin_flag_is_unknown_when_the_export_holds_no_admin_table(tree):
    # "0" here would assert nobody was an admin when the table simply did not arrive.
    private = tree
    (private / "legacy-export/members-admin/admins.csv").unlink()
    rows = _members(pub.build(private, CUTOVER), private)
    assert {r["legacy_is_admin"] for r in rows.values()} == {""}


def test_board_flag_follows_a_roster_carrying_the_cto_record(tree):
    # A current roster's directors must inherit board standing at claim; the
    # tier they revert to is decided at claim, so nothing is carried for it.
    private = tree
    rows = _members(pub.build(private, CUTOVER), private)
    assert {m for m, r in rows.items() if r["legacy_was_board_at_cutover"] == "1"} == {
        "11985", "20"}
    assert {r["legacy_board_underlying_paid_tier"] for r in rows.values()} == {""}


def test_board_flag_is_withheld_when_the_roster_lacks_the_cto_record(tree):
    # A stale roster would grant Tier 3 to former directors.
    private = tree
    _csv(private / "legacy-export/groups/ifpa_committee_members.csv",
         ["CommitteeID", "CommitteeMemberID"], [["1", "20"], ["1", "30"]])
    priv = pub.build(private, CUTOVER)
    rows = _members(priv, private)
    assert {r["legacy_was_board_at_cutover"] for r in rows.values()} == {"0"}
    assert "FAIL" in priv[private / "legacy-publish" / "PUBLISH_REPORT.md"]


def test_report_states_the_cutover_date_and_the_dump_date(tree):
    # A publish whose report names the wrong dump or date cannot be audited later.
    private = tree
    report = pub.build(private, CUTOVER)[private / "legacy-publish/PUBLISH_REPORT.md"]
    assert f"Cutover date (annual memberships measured at): {CUTOVER}" in report
    assert "Members dump taken: 2026-05-29 15:46:52" in report


def _stamp(private_files, private) -> dict[str, str]:
    text = private_files[private / "legacy-publish" / "PUBLISH_STAMP.tsv"]
    return dict(line.split("\t", 1) for line in text.splitlines())


def test_stamp_binds_the_publish_to_its_delivery_and_both_member_files(tree):
    # A stamp that names the wrong delivery or the wrong bytes lets a build load
    # a published member CSV made from another delivery than the export beside it.
    private = tree
    (private / "legacy-export/REFRESH_MANIFEST.tsv").write_text(
        "original_head\taaa111\nlive_head\tbbb222\n"
        "source\tsha256\tbytes\tdialect\tdump_completed\n"
        "members/backups/latest.sql\tccc333\t1\tmariadb\t2026-10-29 18:17:42\n"
        "ifpa/backups/latest.sql\tddd444\t1\tmariadb\t2026-10-29 18:17:42\n",
        encoding="utf-8")
    private_files = pub.build(private, CUTOVER)
    stamp = _stamp(private_files, private)
    export_bytes = (private / "legacy-export/members/members.csv").read_bytes()
    published = private_files[private / "legacy-publish/legacy_members.csv"].encode("utf-8")
    assert stamp == {
        "refresh_live_head": "bbb222", "refresh_original_head": "aaa111",
        "members_dump_sha256": "ccc333", "members_dump_completed": "2026-10-29 18:17:42",
        "export_members_csv_sha256": pub.hashlib.sha256(export_bytes).hexdigest(),
        "published_members_csv_sha256": pub.hashlib.sha256(published).hexdigest(),
        "cutover_date": CUTOVER, "member_rows": "5"}
    report = private_files[private / "legacy-publish/PUBLISH_REPORT.md"]
    assert "bbb222" in report and stamp["published_members_csv_sha256"] in report


def test_a_manifest_without_the_delivery_commit_refuses(tree):
    # Without the commit the stamp cannot tie the publish to a delivery, and the
    # build's preflight would have nothing to compare.
    private = tree
    (private / "legacy-export/REFRESH_MANIFEST.tsv").write_text(
        "original_head\taaa111\n"
        "source\tsha256\tbytes\tdialect\tdump_completed\n"
        "members/backups/latest.sql\tccc333\t1\tmariadb\t2026-10-29 18:17:42\n",
        encoding="utf-8")
    with pytest.raises(pub.Refused, match="live_head"):
        pub.build(private, CUTOVER)


def _tally_rows(private_files, private, name):
    text = private_files[private / "legacy-publish" / "vote-tallies" / name]
    return list(csv.DictReader(io.StringIO(text)))


def test_vote_tallies_count_the_ballots_per_answer_in_issue_order(tree):
    # A miscount, a dropped no-answer ballot or a text sort that puts issue 10
    # before issue 2 would each misstate the IFPA voting record.
    private = tree
    rows = _tally_rows(pub.build(private, CUTOVER), private,
                       "ifpa_issue_vote_tallies.csv")
    assert [(r["issue_id"], r["answer_index"], r["answer_text"], r["derived_votes"])
            for r in rows] == [
        ("2", "1", "Yes", "2"), ("2", "2", "No", "1"),
        ("3", "1", "Maybe", "1"),
        ("10", "0", pub.NO_ANSWER, "2"), ("10", "1", "A", "3"), ("10", "2", "B", "1"),
        ("10", "3", "C", "0"),       # a stored tally with no ballot behind it still shows
    ]
    assert {r["election_id"] for r in rows if r["issue_id"] == "10"} == {"E2"}


def test_vote_reconciliation_names_every_disagreement(tree):
    # Resolving a disagreement silently would hide which record of a vote is wrong.
    private = tree
    rows = _tally_rows(pub.build(private, CUTOVER), private,
                       "tally_reconciliation.csv")
    assert [(r["issue_id"], r["answer_index"], r["stored_tally"], r["capture_count"],
             r["status"]) for r in rows] == [
        ("2", "1", "2", "2", "all three agree"),
        ("2", "2", "1", "", "agrees with stored; not matched in capture"),
        ("3", "1", "1", "4", "agrees with stored; capture says 4"),
        ("10", "0", "", "", "no numbered answer; no stored tally exists for these"),
        ("10", "1", "1", "", "disagree: ballots 3, stored 1"),
        ("10", "2", "0", "", "disagree: ballots 1, stored 0"),
        ("10", "3", "4", "", "disagree: ballots 0, stored 4"),
    ]


def test_no_ballot_level_row_reaches_any_published_file(tree):
    # How a named member voted must never leave the ballots.
    private = tree
    priv = pub.build(private, CUTOVER)
    leaked = [p.name for p, text in priv.items() if BALLOT_MEMBER in text]
    assert leaked == []


def test_a_missing_vote_capture_refuses(tree):
    # Without the capture every cell would read as uncovered by it, rewriting the
    # reconciliation as if the third record did not exist.
    private = tree
    (private / pub.VOTE_CAPTURE_REL).unlink()
    with pytest.raises(pub.Refused, match="vote_result_options.csv"):
        pub.build(private, CUTOVER)


# Election 191's shape: its vote closed after the export was taken, and the
# secretary's capture has not yet been given its result page.
OPEN_AT_EXPORT = "E3"
DEADLINE = 1796111999                    # 2026-12-01 07:59:59 UTC
# The ifpa dump time is recorded with no zone; read as UTC+14, the latest
# offset any zone uses, so the earliest instant it could name is 14 hours
# before the wall-clock text read as UTC.
ZONE_SLACK = 14 * 3600


def _utc_text(epoch: int) -> str:
    import datetime as _dt
    return _dt.datetime.fromtimestamp(epoch, _dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _with_open_election(private, dump_text="2026-10-29 18:17:42", captured=False):
    ex = private / "legacy-export"
    _csv(ex / "ifpa/ifpa_elections.csv", ELECTION_COLUMNS,
         [["E1", "Board vote", "1500000000"], ["E2", "Rules vote", "1600000000"],
          [OPEN_AT_EXPORT, "Board elections", str(DEADLINE)]])
    manifest = ex / "REFRESH_MANIFEST.tsv"
    lines = [l for l in manifest.read_text(encoding="utf-8").splitlines()
             if not l.startswith("ifpa/backups/latest.sql")]
    if dump_text is not None:
        lines.append(f"ifpa/backups/latest.sql\th\t1\tmariadb\t{dump_text}")
    manifest.write_text("\n".join(lines) + "\n", encoding="utf-8")
    rows = [["E1", "Q2", "Yes", "2"], ["E1", "Q3", "Maybe", "4"]]
    if captured:
        rows.append([OPEN_AT_EXPORT, "Director", "Someone", "12"])
    _csv(private / "private_data/vote_result_options.csv",
         ["vote_id", "position", "option", "count"], rows)


def test_a_closed_election_neither_the_export_nor_the_capture_finishes_refuses(tree):
    # Defect caught: an export taken while a vote was open published as that
    # vote's record once it has closed, its counts short of the final ones,
    # with nothing saying so.
    private = tree
    _with_open_election(private)
    with pytest.raises(pub.Refused, match=r'election E3 \("Board elections"\) closed '
                       r'2026-12-01 07:59 UTC, after this export was taken '
                       r'\(2026-10-29 18:17:42\)'):
        pub.build(private, CUTOVER, now=DEADLINE + 1)


def test_the_closed_election_guard_lets_each_complete_record_through(tree):
    # Defect caught: a guard that refuses every export holding a recent vote,
    # which would block the load the ruling allows: the vote still open, the
    # capture holding the closed vote, or an export taken after the close.
    private = tree
    _with_open_election(private)
    pub.build(private, CUTOVER, now=DEADLINE)          # the deadline's own second is open
    _with_open_election(private, captured=True)
    pub.build(private, CUTOVER, now=DEADLINE + 1)
    _with_open_election(private, dump_text=_utc_text(DEADLINE + ZONE_SLACK + 1))
    pub.build(private, CUTOVER, now=DEADLINE + ZONE_SLACK + 2)


def test_the_closed_election_guard_reads_an_unzoned_dump_time_at_its_earliest(tree):
    # Defect caught: the dump time read as UTC when the legacy host wrote local
    # time, so an export dumped hours before the close reads as one taken after
    # it and its partial counts are published as final.
    private = tree
    _with_open_election(private, dump_text=_utc_text(DEADLINE + ZONE_SLACK))
    with pytest.raises(pub.Refused, match="election E3"):
        pub.build(private, CUTOVER, now=DEADLINE + ZONE_SLACK + 2)
    # Several dump times on one row: the earliest one decides.
    both = f"{_utc_text(DEADLINE + ZONE_SLACK + 60)};{_utc_text(DEADLINE)}"
    _with_open_election(private, dump_text=both)
    with pytest.raises(pub.Refused, match="election E3"):
        pub.build(private, CUTOVER, now=DEADLINE + ZONE_SLACK + 120)


def test_the_closed_election_guard_refuses_when_the_dump_time_is_unrecorded(tree):
    # Defect caught: a missing or "-" dump time read as "taken after every
    # close", which waves through the export the guard exists to stop.
    # An unreadable stamp beside a readable one counts as unrecorded too: the
    # unreadable one may be the earliest. A row too short to hold a dump time
    # is unrecorded rather than an error.
    private = tree
    late = _utc_text(DEADLINE + ZONE_SLACK + 60)
    for dump_text in (None, "-", f"{late};not-a-time"):
        _with_open_election(private, dump_text=dump_text)
        with pytest.raises(pub.Refused, match="election E3.*dump time is not recorded"):
            pub.build(private, CUTOVER, now=DEADLINE + ZONE_SLACK + 120)
    _with_open_election(private, dump_text=None)
    manifest = private / "legacy-export" / "REFRESH_MANIFEST.tsv"
    manifest.write_text(manifest.read_text(encoding="utf-8")
                        + "ifpa/backups/latest.sql\th\t1\tmariadb\n", encoding="utf-8")
    with pytest.raises(pub.Refused, match="election E3.*dump time is not recorded"):
        pub.build(private, CUTOVER, now=DEADLINE + 1)


def test_a_credential_column_in_the_export_refuses(tree):
    # A stored password reaching a published file is the one thing that can
    # never be taken back out of git history.
    private = tree
    path = private / "legacy-export/members/members.csv"
    _csv(path, MEMBER_COLUMNS + ["MemberPassword"], [_member("1") + ["pw"]])
    with pytest.raises(pub.Refused, match="MemberPassword"):
        pub.build(private, CUTOVER)


def test_a_missing_export_table_refuses_naming_the_refresh(tree):
    # Publishing around a missing table would write empty tallies that read as
    # "the legacy site held no votes".
    private = tree
    (private / "legacy-export/ifpa/ifpa_issue_votes.csv").unlink()
    with pytest.raises(pub.Refused, match="refresh_legacy_repo_data.py"):
        pub.build(private, CUTOVER)


def test_uncovered_tier_standing_refuses_and_writes_nothing(tree, monkeypatch, capsys):
    # A member arriving at the wrong tier is silent downstream, so no file may be
    # left behind for a later step to load.
    private = tree
    monkeypatch.setattr(pub, "tier_coverage_violation",
                        lambda rec, mapped, epoch: "uncovered" if rec["MemberID"] == "30" else None)
    before = _all_files(private)
    assert pub.main(["--cutover-date", CUTOVER]) == 1
    assert "tier-flag coverage failed on 1 member(s)" in capsys.readouterr().err
    assert _all_files(private) == before


def test_a_missing_private_checkout_refuses_naming_the_setup_script(tree, monkeypatch, capsys):
    # A developer without the private checkout must be told how to wire it, not
    # handed a stack trace or an empty publish.
    private = tree
    monkeypatch.setattr(pub, "PRIVATE", private.parent / "absent")
    assert pub.main(["--cutover-date", CUTOVER]) == 1
    assert "scripts/setup_private_repo.sh" in capsys.readouterr().err
    assert not (private / "legacy-publish").exists()


def test_a_run_writes_private_files_owner_only_and_reruns_identically(tree):
    # Member data readable by another account, or output that changes between
    # identical runs, would each show up as a spurious or unsafe diff to commit.
    private = tree
    # The member CSV already exists in a real checkout, and rewriting a file
    # keeps its old mode whatever the umask says.
    existing = private / "legacy-publish" / "legacy_members.csv"
    existing.parent.mkdir(parents=True, exist_ok=True)
    existing.write_text("old\n")
    existing.chmod(0o644)
    assert pub.main(["--cutover-date", CUTOVER]) == 0
    for name in ("legacy_members.csv", "legacy_members_encoding_problems.csv",
                 "vote-tallies/ifpa_issue_vote_tallies.csv",
                 "vote-tallies/tally_reconciliation.csv",
                 "PUBLISH_REPORT.md", "README.md"):
        assert (private / "legacy-publish" / name).stat().st_mode & 0o077 == 0, name
    first = _all_files(private)
    assert pub.main(["--cutover-date", CUTOVER]) == 0
    assert _all_files(private) == first
