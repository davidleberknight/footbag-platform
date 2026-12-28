# Historical Footbag Pipeline + Platform DB

## Scope

This subtree prepares canonical historical data and loads it into the platform DB.
It is pre-go-live data-load tooling: at cutover the production database becomes the
source of truth, and the subtree, its Python and its CSV inputs are deleted once the
final production load is signed off. How a correction is made now is under
"Source of truth"; once production is live, `.claude/rules/db-write-safety.md` says.

Stay in this lane:
- For repo-root/platform tasks, use repo-root `CLAUDE.md` and the maintainers' private tracker (the `tracker-ops` skill).
- `legacy_data` is primarily the data and freestyle maintainer's area, but task ownership is not siloed: any maintainer may pick up work here, and the data/freestyle maintainer may pull other board tasks. Coordinate on overlapping in-flight changes.

Before editing any pipeline script, loader, canonical generator or identity-lock file, run the
`pipeline-invariant-enforcer` skill: it owns the structural invariants (producer before consumer,
no hidden local state, canonical and derived artifacts never patched in place, identity resolution
upstream only, QC before done) and this file does not restate them.

## Source of truth

- **Nothing is regenerated from an upstream source.** Type a correction into the committed file the
  load reads; Python only loads and derives from those files, and is frozen except for fixes. Never
  run `export_canonical_platform.py` or `05p5_remediate_canonical.py`. Member accounts are the
  exception: the delivery run builds them, and they are corrected through their ruling files.
- **Curated data outranks the dump and the mirror whenever they leave a choice**,
  because a curated file is a human decision about what is true while the other two record what the
  old system happened to store, damage included. This is a per-row override precedence for club and
  member data, not a global ranking: the results lanes are split by era, so a cross-source collision
  there is an error to fix rather than a disagreement to adjudicate.
- **Where no curated decision exists, the dump decides whether a row exists**, and supplies the values for rows that
  exist nowhere else. Legacy deletion was soft (the approval flag set false, the row kept), so the
  dump is the only source that knows a deleted row existed. Clubs are the exception: the club list
  is the mirror's club pages with the curated corrections applied, and the dump supplies no clubs,
  because a club the live site no longer served was deleted in effect.
- **A correction to results or players is made by hand in `event_results/canonical_input/`, the
  source of truth, and to clubs or club members in `seed/`; neither is ever regenerated.** A build
  reads only some of the files in `overrides/`; `README.md`, "Overrides", lists them, and editing
  any other changes nothing in the database. No stage of any pipeline mode writes into the curated
  or overrides trees. Those files are changed by hand or by the dedicated curation tools, never by a run.
- When correcting `canonical_input` by hand, the mirror's result pages are the highest-priority
  evidence for 1997-present results, and structured curated CSVs for pre-1997. The workbook is
  derived only.
- Unknown data stays unknown. Never fabricate results.

`run_pipeline.sh` is authoritative for stage order, script paths and arguments; `README.md`
carries the script catalog, the pipeline modes, and the committed-versus-gitignored input
registers.

## Local-only inputs

Two legacy inputs sit outside version control and are never committed here; never name their
machine-local paths in committed text. Both are optional per machine, and a checkout without
them is a fully supported configuration: when one is absent, say one line naming it, skip only
the step that needs it, and never block unrelated work.

- **The footbag.org mirror**, no longer kept on a workstation; its whole copy is the private cold backup.
  Besides results, it preserves rendered legacy content pages, so a content domain the mirror
  captures is not automatically an uncatalogued loss risk. It is the final capture of the legacy
  site, taken once and never re-crawled; no pipeline mode reads it.
- **The legacy footbag.org database dump**, reached read-only through the repo-root
  `footbag_legacy_repo` symlink. The complete per-module export from the live site, spanning far
  more than members and results. The legacy refresh is the one program that reads it, writing
  vetted per-table CSVs into the private checkout for everything downstream. Agents may read raw
  legacy data on a maintainer machine to investigate, but nothing read from it goes into an issue,
  a log, a test or a committed file. An experiment runs on a scratch clone only: the legacy
  repository and its dumps are never changed. Which modules have arrived is tracked in the
  maintainers' private tracker.

The member load reads only the maintainers' private checkout, reached through the repo-root
`footbag_private_repo` symlink: the published member CSV and the recorded duplicate-account
rulings. Unlike the two inputs above, the checkout is required by the builds that read it:
`--all-data` fails fast without it, the load refuses without the CSV, and a production load
refuses without the rulings. The member-data runner's own help is authoritative for the details.

## Runbook routing

Use the runbooks instead of improvising:

| Task | Runbook |
|---|---|
| Rebuild, QC, or a hand correction to canonical data | `runbooks/complete-pipeline.md` |
| Workbook work | `runbooks/workbook-v22.md` |
| Identity rebuild | `runbooks/rebuild-identity-pipeline.md` |
| Alias cleanup | `runbooks/cleanup-alias-pattern-c.md` |
| QC investigation | `runbooks/pipeline-diagnostics.md` |

DB mutation safety lives in `.claude/rules/db-write-safety.md`. Freestyle tables, the curated
records and their loaders belong to the freestyle subtree, not this one: see `freestyle/CLAUDE.md`.

## Local safety rules

- `inputs/name_variants.csv` is generated: hand edits are clobbered the next time
  `pipeline/identity/build_name_variants.py` runs, so add a pair upstream in
  `overrides/person_aliases.csv` instead.
- All exclusions must be traceable in `overrides/`.
- Verify external URLs before reviewer sign-off; pattern extrapolation is not verification. An
  unverified extrapolated URL may sit in staging with a blank `reviewer`, but promotion needs a
  confirmed fetch (browser, WebFetch, curl, or the source site's own index) captured in `notes`,
  for example `WebFetch 200 YYYY-MM-DD`.
- Edit curated CSVs through the Edit tool; never round-trip with `csv.DictReader ->
  csv.DictWriter`, which can place extra columns under a literal `None` key and truncate the file
  on write. Always `wc -l` before and after.

## Pipeline traps

- **`event_results/canonical_input/` is the source of truth for results and players.** It is
  corrected by hand and rebuilt with `./run_pipeline.sh csv_only` (or `./run_dev.sh --from-csv`),
  never regenerated from the mirror.
- **A partial dictionary rebuild leaves the curator ledger unapplied.** The corrections in
  `freestyle/inputs/curated/tricks/red_corrections_2026_04_20.csv` are applied late in the freestyle rebuild, so re-running an earlier loader
  on its own puts the columns they own back to the values they were correcting, and the later
  integrity failure blames the ledger, which is usually right. Run the whole of `freestyle/run_freestyle.sh` rather than one loader,
  and when a generated artifact disagrees with the dictionary, check the database against the ledger
  before regenerating from it: `assert_db_current` in `scripts/_freestyle_db_freshness.py` is what
  the builders call, and `test_curator_corrections_in_effect.py` is what fails on it.
- Canonical CSVs are deterministic: LF, UTF-8, sorted. Corrections carry provenance metadata, and
  workbook person visibility follows the platform filter.
- Name-variant generators are idempotent; person-likeness gates filter non-person rows; no team
  names ever become person entities; honor overrides are secondary to `AliasResolver`.
- A federation may act as host club for an early event.
- The workbook's EVENT INDEX must match `canonical_input/events.csv` row-for-row. If it diverges,
  debug `build_event_index` or the population of the `events` dict. Build
  steps and the input contract are in `runbooks/workbook-v22.md`.

## Loader contract

For pipeline-regenerated tables (not the freestyle tables, which reconcile in place per
`freestyle/CLAUDE.md`):
- Use DELETE + INSERT, not `INSERT OR IGNORE` alone, inside one transaction spanning both, committed once.
- Scope deletes where multiple owners share a table (`DELETE WHERE source='mirror_mined'`,
  `DELETE WHERE source_scope='PROVISIONAL'`). `historical_persons` is the live case: its canonical
  and provisional cohorts have different owning loaders and each deletes only its own scope, so
  widening either delete destroys the other's rows.
- Report honest counters, as the database write safety rule sets out
  (`.claude/rules/db-write-safety.md`).
- The club loaders are the exception to uniformity: the bootstrap-leader loaders reseed with
  DELETE + INSERT, while the clubs seed and cutover loaders are additive.
- Ambiguous identity resolution never auto-selects; nothing links a member to an old record but the
  member's own claim in the onboarding wizard or an administrator's applied link;
  `name_variants` stores high-confidence entries only; a club's external URL stays hidden on the
  public read until it is verified and not quarantined.
- Business rules belong in the app's services, not in loaders or the DB layer; the app-layer
  contract is `.claude/rules/service-layer.md` and `.claude/rules/db-layer.md`.

## Canonical references

Load only the relevant source:
- Claim, merge, and auto-link design: the Legacy Data Migration decision in DESIGN_DECISIONS,
  with the `M_Claim_Legacy_Account` user story.
- Club classification and onboarding: `clubs/scripts/02_build_legacy_club_candidates.py` is the
  authoritative rule home, with the `M_Complete_Onboarding_Wizard` and `A_Periodic_Club_Cleanup`
  user stories for the member and admin flows.
- Schema, the `name_variants` contract, and the migration staging and bootstrap tables:
  DATA_MODEL and `database/schema.sql`.
- The legacy-site export contract, its credential exclusion, and the persons count baseline:
  GO_LIVE_PLAN.md (private GitHub repo). The pipeline validation gates that check the loaded
  result are in `docs/TESTING.md`.
