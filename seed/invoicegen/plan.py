"""The 40 demo invoices: which vendor, when, and which scenario each one exercises.

Every vendor sends five invoices. Thirty are processed at seed time ("history") and ten are left
in /inbox-drop/pending for the live demo. Scenario coverage (spec §9):

- 5 scanned-looking images: BP-3, HF-2, QD-4, ML-5, VC-4
- 3 duplicates: NW-5 (byte-identical re-send of NW-2), QD-4 (scanned re-send of QD-1, same
  number), CS-5 (re-issued CS-4 under a new number: same total, 4 days later)
- 2 math errors: ML-3 (line items don't add up to the subtotal), HF-5 (subtotal + tax ≠ total)
- 1 changed bank details: BP-5
- 1 huge total: OR-5 (more than 3x the vendor's average)
- plus a missing PO for a vendor that requires one (NW-4) and a vendor that is not in the
  vendor master yet (Verdant Catering, VC-*)
"""

from __future__ import annotations

import random
from dataclasses import dataclass, replace
from datetime import date, timedelta
from decimal import Decimal

from .model import Invoice, LineItem, q
from .vendors import BY_KEY, FRAUD_BANK_ACCOUNT, FRAUD_BANK_LINES, VENDORS, Item, Vendor

H, P = "history", "pending"


@dataclass(frozen=True)
class Slot:
    group: str
    scenarios: tuple[str, ...] = ()
    scanned: bool = False


SLOTS: dict[str, tuple[Slot, ...]] = {
    "NW": (Slot(H), Slot(H), Slot(H), Slot(P, ("missing_po",)), Slot(H, ("exact_duplicate",))),
    "BP": (Slot(H), Slot(H), Slot(H, scanned=True), Slot(H), Slot(P, ("bank_changed",))),
    "HF": (Slot(H), Slot(H, scanned=True), Slot(H), Slot(P), Slot(P, ("math_total",))),
    "CS": (Slot(H), Slot(H), Slot(H), Slot(H), Slot(P, ("fuzzy_duplicate",))),
    "QD": (Slot(H), Slot(H), Slot(H), Slot(H, ("number_duplicate",), scanned=True), Slot(P)),
    "ML": (Slot(H), Slot(H), Slot(H, ("math_line_sum",)), Slot(H), Slot(P, scanned=True)),
    "OR": (Slot(H), Slot(H), Slot(H), Slot(P), Slot(P, ("huge_total",))),
    "VC": (Slot(H, ("new_vendor",)), Slot(H), Slot(H), Slot(P, scanned=True), Slot(H)),
}

# Days before the anchor date for each history slot; vendors are staggered so the history
# spreads over ~6 weeks instead of landing on the same days.
HISTORY_DAYS = (44, 35, 26, 17, 8)

HUGE_ITEMS = (
    Item(
        "Trade show booth package, large-format backdrop 3x6 m", Decimal("1450.00"), Decimal("1450.00"), 2, 2
    ),
    Item("Roll-up banner 85x200 cm", Decimal("129.00"), Decimal("129.00"), 24, 24),
    Item("Vinyl window lettering", Decimal("210.00"), Decimal("210.00"), 6, 6),
)


def _price(rng: random.Random, item: Item) -> Decimal:
    if item.unit_low == item.unit_high:
        return item.unit_low
    steps = int((item.unit_high - item.unit_low) / Decimal("0.50"))
    return item.unit_low + Decimal("0.50") * rng.randint(0, steps)


def _items(rng: random.Random, vendor: Vendor, pool: tuple[Item, ...] | None = None) -> list[LineItem]:
    pool = pool or vendor.items
    if pool is HUGE_ITEMS:
        chosen = list(pool)
    else:
        count = rng.randint(2, min(5, len(pool)))
        chosen = sorted(rng.sample(list(pool), count), key=pool.index)
    lines = []
    for item in chosen:
        qty = rng.randint(item.qty_low, item.qty_high)
        unit = _price(rng, item)
        lines.append(LineItem(item.description, qty, unit, q(unit * qty)))
    return lines


def _po(rng: random.Random, vendor: Vendor) -> str | None:
    if vendor.requires_po or rng.random() < 0.3:
        return f"PO-{rng.randint(55000, 58999)}"
    return None


def build_plan(anchor: date, seed: int = 7) -> list[Invoice]:
    """Returns all 40 invoices in the order they are received."""
    rng = random.Random(seed)
    invoices: dict[str, Invoice] = {}
    received: dict[str, int] = {}

    for vi, vendor in enumerate(VENDORS):
        stagger = vi % 4
        pending_days = [6 - (vi % 3), 3 - (vi % 2)]
        for si, slot in enumerate(SLOTS[vendor.key]):
            key = f"{vendor.key}-{si + 1}"
            if slot.group == H:
                days_ago = HISTORY_DAYS[si] + stagger
            else:
                days_ago = pending_days.pop(0) if pending_days else 2
            inv_date = anchor - timedelta(days=days_ago)
            huge = "huge_total" in slot.scenarios
            items = _items(rng, vendor, HUGE_ITEMS if huge else None)
            subtotal = sum((li.amount for li in items), Decimal("0"))
            po = _po(rng, vendor)
            invoice = Invoice(
                key=key,
                vendor=vendor,
                number=vendor.number_pattern.format(n=vendor.first_number + si * rng.randint(3, 9)),
                invoice_date=inv_date,
                due_date=inv_date + timedelta(days=vendor.terms_days),
                po_number=po,
                items=items,
                subtotal=subtotal,
                tax=q(subtotal * vendor.tax_rate),
                total=Decimal("0"),
                bank_lines=vendor.bank_lines,
                bank_account=vendor.bank_account,
                group=slot.group,
                source="upload" if slot.group == P else rng.choice(("upload", "email")),
                scenarios=list(slot.scenarios),
                scanned=slot.scanned,
            )
            invoice.total = invoice.subtotal + invoice.tax
            invoices[key] = invoice
            # History invoices arrive 0–2 days after their date; pending ones are dropped live.
            received[key] = days_ago - rng.randint(0, 2) if slot.group == H else 0

    _apply_scenarios(invoices, received, anchor)
    order = sorted(invoices, key=lambda k: (-received[k], k))
    for k in order:
        invoices[k].scenarios = sorted(set(invoices[k].scenarios))
        invoices[k].received_days_ago = received[k]
    return [invoices[k] for k in order]


def _apply_scenarios(inv: dict[str, Invoice], received: dict[str, int], anchor: date) -> None:
    # NW-4: Northwind requires a PO, this one has none.
    inv["NW-4"].po_number = None

    # NW-5: the vendor e-mails the exact same PDF as NW-2 again, three weeks later.
    nw2 = inv["NW-2"]
    inv["NW-5"] = replace(
        nw2,
        key="NW-5",
        group=H,
        source="email",
        scenarios=["exact_duplicate"],
        exact_copy_of="NW-2",
        duplicate_of="NW-2",
    )
    received["NW-5"] = max(received["NW-2"] - 20, 1)

    # QD-4: a scanned copy of QD-1 (same invoice number) re-sent later.
    qd1 = inv["QD-1"]
    inv["QD-4"] = replace(
        qd1, key="QD-4", scanned=True, scenarios=["number_duplicate"], duplicate_of="QD-1", source="email"
    )
    received["QD-4"] = max(received["QD-1"] - 18, 1)

    # CS-5: CS-4 re-issued under a new number, same total, 4 days later.
    cs4, cs5 = inv["CS-4"], inv["CS-5"]
    cs4.invoice_date = cs5.invoice_date - timedelta(days=4)
    cs4.due_date = cs4.invoice_date
    received["CS-4"] = (anchor - cs4.invoice_date).days
    cs5.items = [replace(li) for li in cs4.items]
    cs5.subtotal, cs5.tax, cs5.total = cs4.subtotal, cs4.tax, cs4.total
    cs5.duplicate_of = "CS-4"

    # ML-3: one line item missing from the subtotal's arithmetic (subtotal printed 40.00 too high).
    ml3 = inv["ML-3"]
    ml3.subtotal = ml3.subtotal + Decimal("40.00")
    ml3.tax = q(ml3.subtotal * ml3.vendor.tax_rate)
    ml3.total = ml3.subtotal + ml3.tax

    # HF-5: subtotal + tax does not equal the printed total.
    hf5 = inv["HF-5"]
    hf5.total = hf5.subtotal + hf5.tax + Decimal("100.00")

    # BP-5: same vendor, new bank account (classic invoice-redirection fraud).
    bp5 = inv["BP-5"]
    bp5.bank_lines = FRAUD_BANK_LINES
    bp5.bank_account = FRAUD_BANK_ACCOUNT


def vendor_master() -> list[Vendor]:
    return [v for v in VENDORS if v.in_master]


__all__ = ["BY_KEY", "build_plan", "vendor_master"]
