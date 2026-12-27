# Runbook: complete-pipeline

## When to Use
Use this runbook when:
- Rebuilding the database from the committed CSVs (the normal cycle)
- Correcting a result, a player, or a duplicate competition record
- Verifying the system end-to-end after any non-trivial change

Do NOT use this runbook for:
- Workbook-only changes (use the `workbook-v22` runbook)
- Identity lock upgrades (those have their own patch toolchain)

---

## Source of truth
`event_results/canonical_input/*.csv`, `seed/clubs.csv` and `seed/club_members.csv`
are the source of truth, corrected by hand and never regenerated. The canonical
generators under `pipeline/` are retired: never run them, because one overwrites
`event_results/canonical_input/`.

## The One Command
```bash
cd legacy_data
./run_pipeline.sh csv_only      # loads into an existing database
```
From the repository root, `./run_dev.sh --from-csv` drops the database and rebuilds it
whole. `csv_only` copies `canonical_input/` to `out/canonical/`, runs the QC gate, and **fails fast
on a QC hard failure**: the seed build and DB load never run if QC fails.

## Pipeline Modes
| Mode | What it does |
|------|-------------|
| `csv_only` | Committed CSVs → QC gate → seed build → DB load → enrichment C–H plus V |
| `venv` | Builds or refreshes the Python environment, then stops (does not touch the DB) |

With no mode or any other mode the script prints its usage and exits 2.

## Correcting canonical data
1. Edit the CSVs in `event_results/canonical_input/` by hand (`wc -l` before and after).
   Leave `event_count` and `placement_count` in `persons.csv` alone: the load counts both from the
   linked results and ignores the file.
2. `./run_pipeline.sh csv_only`
3. `git diff --stat event_results/canonical_input/` shows only the intended rows.
4. Commit only if QC STATUS: PASS.

Merging a duplicate competition record: remove the duplicate's row from `persons.csv`
and repoint its rows in `event_result_participants.csv` to the surviving person id,
then run `csv_only`. The git diff shows `events.csv` unchanged and only the intended
people changed.

## Do-Not-Regress Rules
- Never commit `event_results/canonical_input/` with QC failing.
- Never commit an edited `seed/clubs.csv` without re-running `npm run verify:seed-urls`
  with the live Safe Browsing key and committing `seed/clubs_url_verdicts.csv` beside it: a
  club website with no verdict is hidden on its public club page.
- Never modify identity lock files directly (`Persons_Truth_Final.csv`, `Placements_ByPerson.csv`).
