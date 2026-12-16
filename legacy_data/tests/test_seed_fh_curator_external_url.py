"""
A curated clip's external URL is seeded unvalidated, since nothing validated it.

The public read trusts external_url_validated_at as the record that the URL
passed the outbound-URL safety checks. The seeder runs no such check on a
file-paired sidecar's externalUrl, and no committed verdict covers those URLs,
so it stores the URL with no validation stamp rather than stamping the seed
time as though a check had passed.

Run from repo root:
    python -m pytest legacy_data/tests/test_seed_fh_curator_external_url.py -v
"""
import json
import sqlite3
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))
import seed_fh_curator  # noqa: E402

TS = "2026-01-15T00:00:00.000Z"
# A link-local metadata address: the kind of URL the safety checks refuse.
UNCHECKED_URL = "http://169.254.169.254/latest/meta-data/"


@pytest.fixture
def con(tmp_path):
    connection = sqlite3.connect(tmp_path / "seed.db")
    connection.executescript((REPO_ROOT / "database" / "schema.sql").read_text(encoding="utf-8"))
    # Only the external URL update is under test, so the uploader member row
    # the media item points at is not built.
    connection.execute("PRAGMA foreign_keys = OFF")
    yield connection
    connection.close()


def test_sidecar_external_url_is_stored_without_a_validation_stamp(con, tmp_path, monkeypatch):
    source_dir = tmp_path / "curated"
    category = source_dir / "freestyle_demos"
    category.mkdir(parents=True)
    (category / "clip.jpg").write_bytes(b"not read: seed_item is replaced below")
    (category / "clip.meta.json").write_text(
        json.dumps({"caption": None, "tags": ["#demo"], "externalUrl": UNCHECKED_URL}),
        encoding="utf-8",
    )

    # seed_item stands in for the photo pipeline: it writes the one row the
    # real one would, keyed by the binary's file name, which the URL update
    # then finds.
    def fake_seed_item(c, item, fh_id, *_rest):
        c.execute(
            """
            INSERT INTO media_items (
                id, created_at, created_by, updated_at, updated_by,
                uploader_member_id, media_type, uploaded_at,
                s3_key_thumb, s3_key_display, source_filename
            ) VALUES ('m1', ?, 'seed', ?, 'seed', ?, 'photo', ?, 't', 'd', 'clip.jpg')
            """,
            (TS, TS, fh_id, TS),
        )

    monkeypatch.setattr(seed_fh_curator, "seed_item", fake_seed_item)
    seed_fh_curator.seed_file_paired_sidecars(con, "fh", source_dir, tmp_path / "media", TS)

    url, validated_at = con.execute(
        "SELECT external_url, external_url_validated_at FROM media_items WHERE id = 'm1'"
    ).fetchone()
    assert url == UNCHECKED_URL
    assert validated_at is None
