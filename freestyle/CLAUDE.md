# CLAUDE.md — freestyle/

Local rules for the pre-go-live freestyle pipeline.

## Scope

This subtree rebuilds the freestyle tables from committed inputs. It keeps
changing after the `legacy_data/` freeze, until it too is deleted after cutover,
so it must stay self-contained:
read only from `freestyle/inputs/` and `freestyle/symbolic_grammar/` (and
`curated/` for media), never from `legacy_data/`, and never from the live network.

## Invariants

- **Nothing is regenerated from an upstream source.** Type a correction into the committed file
  the load reads; the Python is frozen except for fixes. The Emerging Vocabulary generator is the
  exception, kept until version 2.
- **No live fetch, no mirror.** The footbag.org move corpus is the committed
  `inputs/footbag_org_moves_snapshot.csv`, the final capture; it is never
  refreshed and the rebuild never scrapes. The `scripts/ci/check_no_live_pipeline_fetch.sh`
  guard enforces no new live fetch.
- **Two kinds of data live in these tables.** Everything built from `freestyle/inputs/`
  is reproducible: delete it and a refresh puts it back. Curator-authored work (movement
  notations on Emerging Vocabulary rulings, canonical tricks published through the admin
  funnel, and rulings resolved against them) is reproducible only from the curator save
  files under `freestyle/inputs/curator_saves/`; work held only in the database has no
  committed file to restore it. The refresh reconciles the first and preserves the second.
- **The refresh reconciles and verifies in place; it does not clear and repopulate.**
  Each trick-producing loader upserts the rows its own input carries and stamps
  `trick_origin_producer` on insert, ownership settles in a preflight pass before
  anything is written, and retirement runs last over the complete desired map, so no
  producer can delete another's rows and none can reach a curator's. The adjudication
  loader inserts the historical rulings a database is missing, takes a corrected ruling
  from the ledger into a ruling the app has never written to, and verifies the rest,
  refusing rather than repairing when a historical fact disagrees. Both are safe
  to re-run and reach a fixed point in one pass. Do not describe the pipeline as
  delete-and-insert; that was true before the tables held writable authority, and it is
  what made a destructive refresh look safe.
- **Loaders that clear what they load are the ones whose data is wholly derived**:
  consecutive records, modifier registry rows absent from the input, and symbolic
  grammar clear their whole table.
  The records loader is additive (`INSERT OR IGNORE`, no `DELETE`), so a change to an
  existing record needs a fresh database build to take effect.
- **The record CSVs are hand-curated, not generated.**
  `inputs/curated/records/records_master.csv` and
  `inputs/curated/records/consecutives_records.csv` have no producing pipeline and no
  export back out, so those CSVs and the loaded tables are the only two authoritative
  copies. Correct the CSV; once production is live, `.claude/rules/db-write-safety.md` says.
- **Read inputs from `freestyle/inputs/`.** When adding a loader input, put the
  file under `freestyle/inputs/` and reference it via `SCRIPT_DIR.parent` (the
  `freestyle/` root), not `legacy_data/`.
- **Shared helpers live in `scripts/`.** `_trick_canonicalization.py` is used
  by the curator-media seeder, and `_trick_tag_invariant.py` is shared with the
  media QC loaders and the media-acquisition scripts; the QC loaders import it
  via `REPO_ROOT/scripts`. Do not duplicate them here.

## Run / verify

`freestyle/run_freestyle.sh` is the routine refresh against `database/footbag.db`. It
reconciles the committed inputs into the database already there, which overwrites the fields
and replaces the links of every trick those inputs define; its last content-writing stage then applies the
curator save files under `freestyle/inputs/curator_saves/`, so curator work saved through the
admin screens on this machine survives it. It never deletes the database file and is
idempotent. Every rebuild path runs it as one of its own stages, so a rebuild is never
followed by a separate refresh.

Resetting is a different operation and is not this. The reset paths (`./run_dev.sh --reset`,
`--from-csv`, `--all-data`, and `scripts/reset-local-db.sh` beneath them)
delete the database file and rebuild from committed inputs, the curator save files included,
so they reproduce curator work saved through the admin screens; anything held only in the
database is gone. Use a reset deliberately, never as a way to refresh.

The trick-dictionary QC (`22_*`) and the media tag-invariant QC (`25_*`) are hard
gates; the media-coverage QC (`24_*`) is advisory (it audits the curated media
layer, not the table rebuild).

## Never

- Never commit `out/` or `reports/` (gitignored build artifacts).
