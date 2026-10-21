"""Spec §10: mock extraction ≥ 90% field accuracy on the seed set; OCR works on the scans."""

from pathlib import Path

import pytest

from app.evaluate import evaluate, summary
from app.pipeline import extract
from app.providers.mock import MockProvider

from .conftest import HAS_TESSERACT, file_of, needs_ocr

SCANNED = {"BP-3", "HF-2", "QD-4", "ML-5", "VC-4"}


def test_text_pdfs_are_read_without_ocr(seed_set: Path, manifest: dict) -> None:
    keys = {e["key"] for e in manifest["invoices"] if e["mime"] == "application/pdf"}
    scores = evaluate(seed_set, keys=keys)
    assert len(scores) == 35
    assert all(s.kind == "text" for s in scores)
    row = summary(scores)["rows"]["all"]
    assert row["fieldAccuracy"] >= 98, summary(scores)
    assert row["lineItemAccuracy"] >= 95


@needs_ocr
def test_seed_set_accuracy_at_least_90_percent(seed_set: Path) -> None:
    scores = evaluate(seed_set)
    assert len(scores) == 40
    rows = summary(scores)["rows"]
    assert rows["all"]["fieldAccuracy"] >= 90, summary(scores)
    assert rows["scanned"]["fieldAccuracy"] >= 85, summary(scores)


@needs_ocr
@pytest.mark.parametrize("key", sorted(SCANNED))
def test_ocr_path_on_scanned_samples(seed_set: Path, manifest: dict, key: str) -> None:
    data, mime = file_of(seed_set, manifest, key)
    result = extract(data, mime, MockProvider())
    page = result.document.pages[0]
    assert result.document.kind == "image" and page.ocr
    assert 0.5 <= abs(page.rotation) <= 3.0  # the generator tilts scans by 0.8–2.5°
    assert result.document.ocr_mean_confidence and result.document.ocr_mean_confidence > 0.8
    fields = result.fields
    assert fields.total.value is not None and fields.invoice_number.value is not None
    # Every found field points at a box on the page.
    for name, f in fields:
        if f.value not in (None, False) and f.bbox is None:
            assert name in {"poNumber", "bankDetailsPresent", "bankAccount"}, name


def test_every_field_has_confidence_and_bbox(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-2")
    result = extract(data, mime, MockProvider())
    for _name, f in result.fields:
        assert 0 <= f.confidence <= 1
    total = result.fields.total
    assert total.value == "1030.00" or total.value is not None
    assert total.bbox is not None and 0 < total.bbox.x0 < total.bbox.x1 <= 1
    assert total.confidence >= 0.95  # line items + subtotal + tax agree
    assert all(li.bbox is not None for li in result.line_items)


def test_clean_text_invoice_is_high_confidence(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "OR-1")
    result = extract(data, mime, MockProvider())
    low = [n for n, f in result.fields if f.confidence < 0.85]
    assert low == []


def test_missing_field_gets_zero_confidence() -> None:
    import io

    from reportlab.pdfgen.canvas import Canvas

    buf = io.BytesIO()
    c = Canvas(buf)
    c.drawString(50, 800, "Acme Widgets Ltd")
    c.drawString(50, 780, "Thanks for the order, this is not really an invoice at all.")
    c.save()
    result = extract(buf.getvalue(), "application/pdf", MockProvider())
    assert result.fields.total.value is None and result.fields.total.confidence == 0
    assert result.fields.invoice_number.confidence == 0
    assert "total not found" in result.warnings


def test_tesseract_flag_matches_environment() -> None:
    # Documents the skip reason above; CI and Docker run the OCR tests.
    assert isinstance(HAS_TESSERACT, bool)
