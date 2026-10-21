import shutil
from datetime import date
from pathlib import Path

import pytest

from invoicegen.generate import generate

ANCHOR = date(2026, 10, 21)
HAS_TESSERACT = shutil.which("tesseract") is not None
needs_ocr = pytest.mark.skipif(not HAS_TESSERACT, reason="tesseract is not installed (runs in Docker and CI)")


@pytest.fixture(scope="session")
def seed_set(tmp_path_factory: pytest.TempPathFactory) -> Path:
    out = tmp_path_factory.mktemp("seed")
    generate(out, ANCHOR)
    return out


@pytest.fixture(scope="session")
def manifest(seed_set: Path) -> dict:
    import json

    return json.loads((seed_set / "manifest.json").read_text())


def file_of(seed_set: Path, manifest: dict, key: str) -> tuple[bytes, str]:
    entry = next(e for e in manifest["invoices"] if e["key"] == key)
    return (seed_set / "files" / entry["file"]).read_bytes(), entry["mime"]
