"""The observational-universe generator reads only committed freestyle inputs.

Its corpus inputs were relocated out of the research scratch directory into
freestyle/inputs/observational/, so neither the generator nor the consistency gate
that runs it depends on that directory. This guards that regression: the research
directory can be retired without breaking generation.

The ruling ledger in that same directory is now the seed loader's input rather
than the generator's: the adjudications live in the database, and the loader fills
them from this file. It has to stay where the loader expects it.
"""
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
GENERATOR = REPO / "freestyle" / "scripts" / "build_observational_universe_content.py"
LEDGER = REPO / "freestyle" / "inputs" / "observational" / "EV_FORMULA_IDENTITY_ROWS.csv"

# The escape itself, or what is left of a punctuation mark's code in a slug or key.
CHARACTER_CODE = re.compile(r"\\u[0-9a-fA-F]{4}|u20[0-9a-f]{2}")


def test_generator_references_no_research_directory():
    src = GENERATOR.read_text(encoding="utf-8")
    assert "exploration" not in src, (
        "build_observational_universe_content.py must not reference the research "
        "scratch directory; its inputs live under freestyle/inputs/. Found a reference."
    )


def test_ruling_ledger_lives_where_the_seed_loader_reads_it():
    assert LEDGER.exists(), (
        f"the ruling ledger must exist at {LEDGER}; the adjudication seed loader "
        "reads it from the committed freestyle inputs to fill the database table "
        "the generator classifies from."
    )


def test_no_freestyle_input_spells_a_character_as_its_code():
    """A name typed as "Scorpion\\u2019s" is shown to a reader as exactly that, and
    its slug and identity key carry the stray digits, so the source holds the
    character itself."""
    inputs = sorted((REPO / "freestyle" / "inputs").rglob("*.csv"))
    assert inputs, "no freestyle input CSV was found to check"
    offenders = [
        f"{path.relative_to(REPO)}:{number}"
        for path in inputs
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1)
        if CHARACTER_CODE.search(line)
    ]
    assert not offenders, f"type the character itself, not its code, in: {offenders}"
