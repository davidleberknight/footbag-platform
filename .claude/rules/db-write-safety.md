---
paths:
  - "scripts/**"
  - "database/**"
  - "legacy_data/**/*.py"
  - "legacy_data/**/*.sh"
  - "freestyle/loaders/**"
  - "freestyle/scripts/**"
  - "freestyle/tools/**"
  - "freestyle/*.sh"
---

# Database write safety

Three kinds of script write to the database, and their safeguards differ.

## Rebuild loaders

A loader that runs inside a from-scratch rebuild (`scripts/reset-local-db.sh`,
`legacy_data/run_pipeline.sh`) writes a database the rebuild created
and can recreate, so it needs no apply flag, audit CSV or rollback SQL. It still:

- writes each table set in one transaction, committed once, so a failure leaves no half-loaded table;
- replaces a pipeline-regenerated table with DELETE + INSERT inside that transaction, scoping the
  DELETE where owners share a table (the loader contract in `legacy_data/CLAUDE.md`);
- refuses on a missing input or unmet precondition rather than skipping rows;
- refuses, before writing, an input in which two rows share a key the table holds once: under
  `INSERT OR IGNORE` or an upsert the second row is otherwise silently dropped or overwrites the
  first;
- reports honest counters: it counts an insert only when `rowcount` shows one, never a raw `+= 1`
  after `INSERT OR IGNORE`, and names every skipped row's category: dedup, FK miss, PK collision,
  bad row.

## Freestyle refresh

`freestyle/run_freestyle.sh` reconciles and verifies in place and never deletes the database; its
loader contract is `freestyle/CLAUDE.md`, not delete-and-insert.

## In-place patches

A script that changes rows in a database it did not just build (an identity patch, a link
reconciliation, a backfill, any write to staging or production data):

- runs a read-only diagnostic first and validates its preconditions;
- is a dry run by default and writes only with an explicit `--apply` flag;
- writes an audit CSV of every row it will change, and the rollback SQL that restores them, before
  writing;
- makes all its writes in one transaction.

`legacy_data/member_data_scripts/apply_reconciled_links.py` is the model. Such data is never
changed by hand-typed SQL; write the script. This section applies to production only while it is
not live.

A migration carrying a `-- DATA CHANGE:` line writes no audit CSV or rollback SQL: its rollback
is the pre-migration snapshot the migrating deploy pins off the host under
`pre-migration/<migration>/`, kept thirty days.

## Once production is live

Its database is the only source of truth, and a committed CSV, sidecar or seeder corrects nothing
there. Correct it on the admin page that owns the record. Where none does, write a committed
migration with a `-- DATA CHANGE:` line, rehearsed on a fresh staging copy (`src/db/CLAUDE.md`) and
holding no private data. A historical result needs published evidence either way.
