"""Invoice data, formatting helpers and the ground-truth representation."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from .vendors import Vendor

CENT = Decimal("0.01")


def q(value: Decimal) -> Decimal:
    return value.quantize(CENT, rounding=ROUND_HALF_UP)


def fmt_amount(value: Decimal, number_format: str) -> str:
    """1234.5 → '1,234.50' (us) or '1.234,50' (eu)."""
    text = f"{q(value):,.2f}"
    if number_format == "eu":
        text = text.replace(",", "_").replace(".", ",").replace("_", ".")
    return text


def fmt_qty(qty: int) -> str:
    return f"{qty:,}"


def fmt_date(d: date, pattern: str) -> str:
    # %d gives a leading zero; US-style "Sep 04, 2026" is common on real invoices, so keep it.
    return d.strftime(pattern)


@dataclass
class LineItem:
    description: str
    qty: int
    unit_price: Decimal
    amount: Decimal


@dataclass
class Invoice:
    """Everything printed on one invoice. Ground truth is exactly what is printed."""

    key: str  # e.g. "NW-2"
    vendor: Vendor
    number: str
    invoice_date: date
    due_date: date
    po_number: str | None
    items: list[LineItem]
    subtotal: Decimal
    tax: Decimal
    total: Decimal
    bank_lines: tuple[str, ...]
    bank_account: str | None
    group: str  # history | pending
    source: str  # upload | email
    scenarios: list[str] = field(default_factory=list)
    scanned: bool = False
    duplicate_of: str | None = None  # key of the original for duplicate scenarios
    exact_copy_of: str | None = None  # same bytes as another file
    received_days_ago: int = 0  # when it arrives, relative to the anchor date

    @property
    def tax_rate(self) -> Decimal:
        return self.vendor.tax_rate

    def ground_truth(self) -> dict[str, Any]:
        v = self.vendor
        return {
            "vendorName": v.name,
            "vendorTaxId": v.tax_id,
            "invoiceNumber": self.number,
            "invoiceDate": self.invoice_date.isoformat(),
            "dueDate": self.due_date.isoformat(),
            "currency": v.currency,
            "subtotal": str(q(self.subtotal)),
            "tax": str(q(self.tax)),
            "total": str(q(self.total)),
            "poNumber": self.po_number,
            "paymentTerms": v.terms_text,
            "bankDetailsPresent": bool(self.bank_lines),
            "bankAccount": self.bank_account,
            "lineItems": [
                {
                    "description": li.description,
                    "qty": str(li.qty),
                    "unitPrice": str(q(li.unit_price)),
                    "amount": str(q(li.amount)),
                }
                for li in self.items
            ],
        }
