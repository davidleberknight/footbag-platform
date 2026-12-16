# Migrations

This directory holds the post-go-live migration chain, and it stays empty until go-live.

Before go-live, `../schema.sql` is the entire schema. Every database is built from that file and
the whole database is replaced on each deploy, so a schema change is an edit to `../schema.sql`
followed by a rebuild, and it reaches every environment that way. A migration file placed here in
that phase would be recorded as already applied by every fresh build and executed by nothing,
which is why `tests/integration/schemaMigrations.parity.test.ts` asserts this directory holds no
SQL and turns red the moment one lands.

After go-live, production is the one database that is never rebuilt, and a migration file becomes
the only way a schema change reaches it. Those files ship through `scripts/deploy-migrate.sh`,
which takes an on-host copy and an off-host snapshot, applies the migration and its ledger row in
one transaction, checks integrity and foreign keys, and restores the pre-migration copy on failure.
The ledger row records who applied the migration.

Files are named `NNNN_snake_case_description.sql`, numbered from `0001` with no repeat and no gap;
`scripts/ci/check_migration_names.sh` enforces that. The deploy refuses a numbered file unless every
lower-numbered one is already in the database's ledger, and a production migration must be one of
these committed, numbered files. Every build records a baseline row, `baseline:schema.sql`, with
the checksum of the schema it was built from, so the chain is anchored to a known starting point. Migrations are additive:
`scripts/ci/check_migrations_additive.sh` refuses a drop, a rename, a direct edit of the schema
table, and any statement that writes or removes rows, and a genuine contraction arrives as its own
later release. A statement that means one of those says so on its own line or just above it, with
`-- CONTRACTION:` for a schema removal and `-- DATA CHANGE:` for one that touches rows; the marker
is read per statement, so it never covers the next one.

The chain starts from a frozen copy of the schema, `../baseline-schema.sql`, committed with the
release-candidate freeze by `scripts/freeze-schema-baseline.sh` and never edited once production
is live. `scripts/ci/check_schema_baseline.sh` builds that baseline, applies every file here in
order, and refuses unless the result has the tables, columns, keys and indexes of a fresh build of
`../schema.sql`, so a schema change reaches production only with its migration. The production
deploy also refuses a release whose baseline is not the one recorded in the database's
`baseline:schema.sql` ledger row.

The ledger is described in DATA_MODEL's `schema_migrations` entry; the before-and-after-go-live
rule and its reasoning live in `../../src/db/CLAUDE.md`. A test that needs to exercise the migrating deploy before go-live
authors a throwaway migration outside this directory and hands it to the deploy by path.
