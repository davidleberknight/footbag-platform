# Runbook: rebuild-identity-pipeline

## When to Use
Invoke when:
- Changing alias logic, identity resolution, or person generation
- Fixing duplicate persons or alias drift
- Verifying identity pipeline correctness end-to-end

Do NOT use for:
- Workbook-only changes
- Minor UI work
- Non-identity pipeline changes

---

## Goal
Rebuild the identity layer deterministically and validate:
- persons_master.csv
- SQLite DB person tables
- duplicate-person QC

---

## Steps

```bash
# 1. Rebuild everything in order (replaces the dev database)
./run_dev.sh --from-csv

# 2. QC
python3 legacy_data/pipeline/qc/check_alias_duplicate_persons.py