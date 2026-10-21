from __future__ import annotations

from typing import Protocol

from ..documents import Document
from ..schema import Fields, LineItem


class ExtractionProvider(Protocol):
    """Turns a loaded document into fields + line items (+ warnings)."""

    name: str

    def extract(self, doc: Document) -> tuple[Fields, list[LineItem], list[str]]: ...
