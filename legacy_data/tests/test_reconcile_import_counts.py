"""The member-load reconciliation: every row the intake drops between the delivered
member data and the loaded accounts is accounted for by a named file, and what the
database must hold is stated as counts and digests.

Every expected figure and digest below is written by hand from the rows each case
builds, never by calling the reconciler's own helpers.
"""
import csv
import hashlib
import importlib.util
from pathlib import Path

_SCRIPT = Path(__file__).resolve().parents[1] / "member_data_scripts" / "reconcile_import_counts.py"
_spec = importlib.util.spec_from_file_location("reconcile_import_counts", _SCRIPT)
ric = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ric)

FIELDS = ["legacy_member_id", "member_valid", "legacy_user_id", "real_name", "country",
          "is_bap", "legacy_ever_paid_tier2", "legacy_ever_paid_tier1_lifetime",
          "legacy_tier1_annual_active_at_cutover"]
EXCLUSION_FIELDS = ["legacy_member_id", "exclusion_rule", "pulled_back"]
MAP_FIELDS = ["group_id", "match_key", "survivor_legacy_member_id",
              "loser_legacy_member_id", "survivor_email_union"]


def _write(path: Path, fields, rows):
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=fields, lineterminator="\n")
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, "") for k in fields})


def _sha(lines):
    return hashlib.sha256("".join(f"{line}\n" for line in lines).encode("utf-8")).hexdigest()


def _member(pk, **kw):
    row = {"legacy_member_id": pk, "member_valid": "1", "real_name": f"Name {pk}",
           "legacy_user_id": f"u{pk}", "country": "USA", "is_bap": "0",
           "legacy_ever_paid_tier2": "0", "legacy_ever_paid_tier1_lifetime": "0",
           "legacy_tier1_annual_active_at_cutover": "0"}
    row.update(kw)
    return row


def _build(tmp_path, *, delivered, final=None, reconciled=None, merged=None, losers=None,
           exclusions=()):
    """Writes one intake's files and returns their paths. final and reconciled default
    to the delivered rows; merged and the merge map are written only when given."""
    paths = {name: tmp_path / f"{name}.csv" for name in ric.DEFAULTS}
    _write(paths["delivered"], FIELDS, delivered)
    _write(paths["final"], FIELDS, delivered if final is None else final)
    _write(paths["reconciled"], FIELDS, delivered if reconciled is None else reconciled)
    if merged is not None:
        _write(paths["merged"], FIELDS, merged)
    if losers is not None:
        _write(paths["merge_map"], MAP_FIELDS,
               [{"group_id": "g1", "survivor_legacy_member_id": "1", "loser_legacy_member_id": loser}
                for loser in losers])
    _write(paths["exclusions"], EXCLUSION_FIELDS, list(exclusions))
    return paths


def _run(paths):
    return ric.main([arg for name, p in paths.items()
                     for arg in (f"--{name.replace('_', '-')}", str(p))])


def _expect(capsys):
    out = capsys.readouterr().out
    return out, {line.split(" ", 1)[1].split("=")[0]: line.rsplit("=", 1)[1]
                 for line in out.splitlines() if line.startswith("EXPECT ")}


# A whole final load: a merge, every exclusion shape the loader records, and the
# spot columns as the loader stores them.
def _full_load(tmp_path):
    delivered = [
        _member("1", country=" Poland "),          # survivor of the merge; trimmed like the loader
        _member("2"),                               # merge loser
        _member("3", member_valid="0"),             # excluded, not pulled back
        _member("4", member_valid="0", is_bap="yes"),  # excluded but pulled back: loaded
        _member("5"),                               # exact repeat of itself below
        _member("5"),
        _member("6", legacy_user_id="shared"),      # shared login: dropped
        _member("7", legacy_user_id="shared"),      # shared login: dropped
        _member("8", member_valid="0", legacy_user_id="shared"),  # pulled back, then a shared login
        _member("", member_valid="1"),              # no id at all
    ]
    merged = [r for r in delivered if r["legacy_member_id"] != "2"]
    exclusions = [
        {"legacy_member_id": "3", "exclusion_rule": "member_valid", "pulled_back": "0"},
        {"legacy_member_id": "4", "exclusion_rule": "member_valid", "pulled_back": "1"},
        {"legacy_member_id": "5", "exclusion_rule": "duplicate", "pulled_back": "0"},
        {"legacy_member_id": "6", "exclusion_rule": "user_id_conflict", "pulled_back": "0"},
        {"legacy_member_id": "7", "exclusion_rule": "user_id_conflict", "pulled_back": "0"},
        {"legacy_member_id": "8", "exclusion_rule": "member_valid", "pulled_back": "1"},
        {"legacy_member_id": "8", "exclusion_rule": "user_id_conflict", "pulled_back": "1"},
        {"legacy_member_id": "<missing-id>", "exclusion_rule": "malformed", "pulled_back": "0"},
    ]
    return _build(tmp_path, delivered=delivered, merged=merged, losers=["2"], exclusions=exclusions)


def test_a_full_load_reconciles_to_the_accounts_the_loader_kept(tmp_path, capsys):
    # Defect caught: the expected figure miscounts a pulled-back row, an exact
    # repeat or a pulled-back row then dropped for a shared login, so the operator
    # is told production lost or gained accounts it did not.
    assert _run(_full_load(tmp_path)) == 0
    out, exp = _expect(capsys)
    assert exp["delivered"] == "10", out
    assert exp["merged_away"] == "1", out
    # 3, the repeat of 5, 6, 7, 8 (its shared-login row) and the id-less row.
    assert exp["excluded"] == "6", out
    # Kept: 1, 4 and 5.
    assert exp["loaded"] == "3", out
    assert exp["ids_sha256"] == _sha(["1", "4", "5"]), out


def test_spot_columns_are_digested_as_the_loader_stores_them(tmp_path, capsys):
    # Defect caught: an untrimmed value or an unread flag spelling makes the
    # build's digest differ from production's on every real load.
    assert _run(_full_load(tmp_path)) == 0
    out, exp = _expect(capsys)
    assert exp["col country"] == _sha(["1\tPoland", "4\tUSA", "5\tUSA"]), out
    assert exp["col is_bap"] == _sha(["1\t0", "4\t1", "5\t0"]), out
    assert exp["col legacy_user_id"] == _sha(["1\tu1", "4\tu4", "5\tu5"]), out


def test_a_repeat_of_a_pulled_back_account_is_a_dropped_row(tmp_path, capsys):
    # Defect caught: the loader marks every exclusion of a pulled-back id as
    # pulled back, its exact repeat included, so a correct load with a repeated
    # linked account is refused as an unaccounted drop.
    rows = [_member("4", member_valid="0"), _member("4", member_valid="0")]
    paths = _build(tmp_path, delivered=rows, exclusions=[
        {"legacy_member_id": "4", "exclusion_rule": "member_valid", "pulled_back": "1"},
        {"legacy_member_id": "4", "exclusion_rule": "duplicate", "pulled_back": "1"}])
    assert _run(paths) == 0, capsys.readouterr().out
    out, exp = _expect(capsys)
    assert (exp["excluded"], exp["loaded"]) == ("1", "1"), out


def test_ids_are_ordered_by_their_bytes_not_by_case(tmp_path, capsys):
    # Defect caught: the build orders ids case-blind while SQLite's binary order
    # puts "B" before "a", so every real load with mixed-case ids reads as
    # different ids.
    rows = [_member("a"), _member("B")]
    assert _run(_build(tmp_path, delivered=rows)) == 0
    out, exp = _expect(capsys)
    assert exp["ids_sha256"] == _sha(["B", "a"]), out


def test_ids_are_ordered_by_their_bytes_as_the_host_orders_them(tmp_path, capsys):
    # Defect caught: the build sorts "10" after "9" while SQLite's binary order
    # puts it first, so every real load reads as different ids.
    rows = [_member("9"), _member("10")]
    assert _run(_build(tmp_path, delivered=rows)) == 0
    out, exp = _expect(capsys)
    assert exp["ids_sha256"] == _sha(["10", "9"]), out


def test_without_the_account_rulings_the_reconciled_csv_is_the_load_input(tmp_path, capsys):
    # Defect caught: a load with no merge files is refused, so a staging check
    # of a load without the rulings can never run.
    rows = [_member("1"), _member("2", member_valid="0")]
    paths = _build(tmp_path, delivered=rows, exclusions=[
        {"legacy_member_id": "2", "exclusion_rule": "member_valid", "pulled_back": "0"}])
    assert _run(paths) == 0
    out, exp = _expect(capsys)
    assert (exp["merged_away"], exp["loaded"]) == ("0", "1"), out


def test_a_row_lost_where_every_row_is_kept_fails_naming_the_stage(tmp_path, capsys):
    # Defect caught: the honours join silently drops an account and the check
    # passes because the later stages agree with each other.
    rows = [_member("1"), _member("2")]
    assert _run(_build(tmp_path, delivered=rows, final=rows[:1])) == 1
    out = capsys.readouterr().out
    assert out.startswith("NOT RECONCILED: honours join"), out
    assert "EXPECT" not in out


def test_a_row_the_merge_drops_without_naming_it_fails(tmp_path, capsys):
    # Defect caught: the merge drops an account its map does not name, and the
    # check passes because the loaded count still matches the merged CSV.
    rows = [_member("1"), _member("2"), _member("3")]
    paths = _build(tmp_path, delivered=rows, merged=rows[:1], losers=["2"])
    assert _run(paths) == 1
    assert capsys.readouterr().out.startswith("NOT RECONCILED: merge"), "unnamed merge drop passed"


def test_a_merge_map_from_another_build_fails(tmp_path, capsys):
    # Defect caught: a stale map names losers this build never had, and the
    # reconciliation is computed against the wrong merge.
    rows = [_member("1"), _member("2")]
    paths = _build(tmp_path, delivered=rows, merged=rows, losers=["99"])
    assert _run(paths) == 1
    assert "not from this build" in capsys.readouterr().out


def test_a_loaded_row_with_no_recorded_exclusion_fails(tmp_path, capsys):
    # Defect caught: the load drops a row its exclusions file does not record,
    # and the expected count is taken on trust.
    # Two rows in, one account, and no exclusion recorded for the second row.
    paths = _build(tmp_path, delivered=[_member("1"), _member("1")])
    assert _run(paths) == 1
    assert capsys.readouterr().out.startswith("NOT RECONCILED: load"), "unrecorded drop passed"


def test_an_exclusions_file_from_another_build_fails(tmp_path, capsys):
    # Defect caught: a stale exclusions file names ids this load never read.
    paths = _build(tmp_path, delivered=[_member("1")], exclusions=[
        {"legacy_member_id": "77", "exclusion_rule": "member_valid", "pulled_back": "0"}])
    assert _run(paths) == 1
    assert "not from this build" in capsys.readouterr().out


def test_one_merge_file_without_the_other_fails(tmp_path, capsys):
    # Defect caught: a merged CSV left from an earlier run is read as this
    # build's load input though no merge map came with it.
    rows = [_member("1")]
    assert _run(_build(tmp_path, delivered=rows, merged=rows)) == 1
    assert "merge map is missing" in capsys.readouterr().out


def test_a_merge_map_without_its_merged_csv_fails(tmp_path, capsys):
    # Defect caught: the build had the account rulings but its merged CSV is
    # gone, and the check silently reconciles the unmerged CSV instead.
    rows = [_member("1"), _member("2")]
    assert _run(_build(tmp_path, delivered=rows, losers=["2"])) == 1
    assert "merged member CSV is missing" in capsys.readouterr().out


def test_a_missing_file_names_the_deploy_that_writes_it(tmp_path, capsys):
    # Defect caught: the operator meets a stack trace instead of the step to run.
    paths = _build(tmp_path, delivered=[_member("1")])
    paths["exclusions"].unlink()
    assert _run(paths) == 1
    out = capsys.readouterr().out
    assert "exclusions file is missing" in out and "deploy_to_aws.sh --all-data" in out


def test_no_member_id_or_value_is_printed(tmp_path, capsys):
    # Defect caught: an id, name or address reaches output a wrapper or agent
    # session captures.
    assert _run(_full_load(tmp_path)) == 0
    out = capsys.readouterr().out
    for token in ("Name 1", "Poland", "u4", "shared"):
        assert token not in out, token
