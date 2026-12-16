# `pipeline/identity/` — shared identity primitives

Modules in this subtree own the rules by which raw player names resolve to
canonical person identities. Every stage that touches persons must route
through these modules; ad-hoc name normalization or alias lookup elsewhere
in the pipeline is a bug.

## Modules

| Module                     | Purpose                                                                                  |
|----------------------------|------------------------------------------------------------------------------------------|
| `alias_resolver.py`        | Canonical resolver over `overrides/person_aliases.csv` + `out/canonical/persons.csv`. Single source of truth for name → `person_id`. |
| `person_gate.py`           | `_is_person_like` predicate shared by ingress stages (keeps junk strings out of the person pool). |
| `stub_uuid.py`             | Deterministic Class-B UUID5 generation for provisional / pending-identity names.         |
| `build_name_variants.py`   | Build `inputs/name_variants.csv` from aliases + display-names + BAP + canonical persons. |

## `build_name_variants.py` — when to re-run

The output `legacy_data/inputs/name_variants.csv` is deterministic for a
given set of inputs. Regenerate any time an upstream source changes:

- `overrides/person_aliases.csv` edited (alias cleanup, Bucket-2 resolution)
- `inputs/identity_lock/Person_Display_Names_v1.csv` extended with new curated
  display-name mappings
- `inputs/bap_data_updated.csv` refreshed after a BAP honor list update
- `out/canonical/persons.csv` changes (e.g. after a hand correction to
  `event_results/canonical_input/persons.csv`, which `csv_only` copies there)

Run from `legacy_data/` with the venv active:

```bash
python pipeline/identity/build_name_variants.py
```

Review the `git diff` of `inputs/name_variants.csv`. The file is a curated
seed, not a pipeline cache; diffs are intentional and human-reviewable. The
DB load is wired: `run_pipeline.sh` loads it in PHASE V (and
`scripts/reset-local-db.sh` loads it too), and
`pipeline/qc/check_name_variants.py` runs under `run_qc.py`.

## Loader policy

- **high**-confidence rows are eligible for production use: the loader
  writes them to the DB `name_variants` table (source=`mirror_mined`).
- **medium**-confidence rows are reported but not loaded. They surface in
  the loader's staging artifact for human review; the claim matcher never
  sees them.

## Where name_variants is read

`name_variants` is a **platform-side** table (`database/schema.sql`). Its
reader is the onboarding claim step: `src/services/legacyMatchingService.ts`
uses the HIGH rows as whole-name variants when matching a member's name
against old accounts and competition records. A match there is a candidate
the member may claim, subject to the claim step's email or date-of-birth
corroboration; nothing links an account to a record automatically.

- **QC:** `pipeline/qc/check_name_variants.py` runs under `run_qc.py` as a
  hard check, so a structurally broken CSV fails the run.
- **Loader:** `legacy_data/scripts/load_name_variants_seed.py` loads only HIGH rows
  with `source='mirror_mined'`; MEDIUM rows go to
  `out/name_variants_deferred.csv` for review and are never inserted.
  `run_pipeline.sh` (PHASE V) and `scripts/reset-local-db.sh` both run it.

### Pipeline-side hook (optional, deferred)

If the pipeline itself ever needs to use variants (e.g. to collapse
near-duplicate raw player tokens before persons.csv is built), the hook
sits **outside** `AliasResolver`, as a pre-step:

    raw_name
      → normalize_name                (alias_resolver.normalize_name)
      → name_variants lookup          (optional pre-step; variant → canonical_normalized)
      → AliasResolver.resolve         (unchanged: alias registry, then canonical index)
      → canonical person_id

`AliasResolver` itself stays alias-registry-first. Do not fold
`name_variants` into `resolve()`; keep the consultation explicit at the
call site so every ingress point that opts in is auditable. Candidate
call sites when this lands: `pipeline/02p5_player_token_cleanup.py` and
`persons/provisional/scripts/03_reconcile_provisional_to_historical.py`.

No pipeline ingress opts in today. `out/canonical/*.csv` remains
produced without any name_variants consultation — Phase 2 does not
change canonical outputs.
