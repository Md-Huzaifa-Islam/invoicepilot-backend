"""The /extract response contract.

Every extracted value carries a confidence in [0, 1], the text it was read from and a bounding
box (page index + coordinates normalised to the page, origin top-left), so the review UI can
highlight it. Money and quantities are decimal strings to avoid float rounding.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class BBox(Model):
    page: int = Field(ge=0)
    x0: float = Field(ge=0, le=1)
    y0: float = Field(ge=0, le=1)
    x1: float = Field(ge=0, le=1)
    y1: float = Field(ge=0, le=1)


class FieldValue(Model):
    value: str | bool | None
    confidence: float = Field(ge=0, le=1)
    source_text: str | None = None
    bbox: BBox | None = None


class LineItem(Model):
    description: FieldValue
    qty: FieldValue
    unit_price: FieldValue
    amount: FieldValue
    bbox: BBox | None = None


FIELD_NAMES: tuple[str, ...] = (
    "vendorName",
    "vendorTaxId",
    "invoiceNumber",
    "invoiceDate",
    "dueDate",
    "currency",
    "subtotal",
    "tax",
    "total",
    "poNumber",
    "paymentTerms",
    "bankDetailsPresent",
    "bankAccount",
)


class Fields(Model):
    vendor_name: FieldValue
    vendor_tax_id: FieldValue
    invoice_number: FieldValue
    invoice_date: FieldValue
    due_date: FieldValue
    currency: FieldValue
    subtotal: FieldValue
    tax: FieldValue
    total: FieldValue
    po_number: FieldValue
    payment_terms: FieldValue
    bank_details_present: FieldValue
    bank_account: FieldValue


class PageInfo(Model):
    width: float
    height: float
    # Degrees the page image was rotated to straighten it (render applies the same rotation).
    rotation: float = 0.0
    ocr: bool = False


class DocumentInfo(Model):
    kind: Literal["text", "scanned", "image"]
    pages: list[PageInfo]
    text_chars: int
    ocr_mean_confidence: float | None = None


class ExtractionResult(Model):
    fields: Fields
    line_items: list[LineItem]
    document: DocumentInfo
    extracted_by: str
    extraction_ms: int
    warnings: list[str] = []
