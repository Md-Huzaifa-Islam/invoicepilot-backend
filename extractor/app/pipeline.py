"""Document → ExtractionResult, with timing and the provider fallback chain."""

from __future__ import annotations

import logging
import time

from .documents import Document, load
from .providers.base import ExtractionProvider
from .providers.mock import MockProvider
from .schema import DocumentInfo, ExtractionResult, PageInfo

log = logging.getLogger(__name__)


def extract(data: bytes, mime: str | None, provider: ExtractionProvider) -> ExtractionResult:
    started = time.perf_counter()
    doc = load(data, mime)
    warnings: list[str] = []
    used = provider.name
    try:
        fields, items, warnings = provider.extract(doc)
    except Exception as exc:
        if isinstance(provider, MockProvider):
            raise
        # A provider outage must not stop intake: fall back to the heuristics, which are
        # deterministic, and say so (the invoice then shows "extracted by mock (fallback)").
        log.warning("provider %s failed, falling back to heuristics: %s", provider.name, exc)
        fields, items, warnings = MockProvider().extract(doc)
        warnings = [f"{provider.name} failed ({type(exc).__name__}); used the heuristic extractor", *warnings]
        used = f"mock (fallback from {provider.name})"
    return ExtractionResult(
        fields=fields,
        line_items=items,
        document=describe(doc),
        extracted_by=used,
        extraction_ms=round((time.perf_counter() - started) * 1000),
        warnings=warnings,
    )


def describe(doc: Document) -> DocumentInfo:
    return DocumentInfo(
        kind=doc.kind,  # type: ignore[arg-type,unused-ignore]
        pages=[PageInfo(width=p.width, height=p.height, rotation=p.rotation, ocr=p.ocr) for p in doc.pages],
        text_chars=doc.text_chars,
        ocr_mean_confidence=doc.ocr_mean_confidence,
    )
