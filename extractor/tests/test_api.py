import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app

from .conftest import file_of, needs_ocr

client = TestClient(app)


def test_health() -> None:
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["provider"] == "mock"


def test_extract_pdf(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "HF-1")
    res = client.post("/extract", files={"file": ("HF-1.pdf", data, mime)})
    assert res.status_code == 200
    body = res.json()
    assert body["extractedBy"] == "mock"
    assert body["fields"]["currency"]["value"] == "EUR"
    assert body["fields"]["invoiceNumber"]["bbox"]["page"] == 0
    doc = body["document"]
    assert doc["kind"] == "text" and doc["ocrMeanConfidence"] is None
    assert doc["pages"][0]["width"] == pytest.approx(595.28, abs=0.01)  # A4 in points
    assert doc["pages"][0]["ocr"] is False
    assert body["lineItems"][0]["unitPrice"]["value"]


def test_extract_rejects_other_files() -> None:
    res = client.post("/extract", files={"file": ("notes.txt", b"hello invoice", "text/plain")})
    assert res.status_code == 415
    res = client.post("/extract", files={"file": ("empty.pdf", b"", "application/pdf")})
    assert res.status_code == 400


def test_render_pdf_page(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-1")
    res = client.post("/render", files={"file": ("a.pdf", data, mime)}, data={"page": "0", "width": "800"})
    assert res.status_code == 200 and res.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(res.content)).width == 800
    res = client.post("/render", files={"file": ("a.pdf", data, mime)}, data={"page": "3"})
    assert res.status_code == 404


@needs_ocr
def test_render_scan_matches_extraction_rotation(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "BP-3")
    extracted = client.post("/extract", files={"file": ("s.png", data, mime)}).json()
    rotation = extracted["document"]["pages"][0]["rotation"]
    res = client.post("/render", files={"file": ("s.png", data, mime)}, data={"rotation": str(rotation)})
    assert res.status_code == 200
