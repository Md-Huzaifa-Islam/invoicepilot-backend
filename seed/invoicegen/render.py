"""Draws an invoice as a PDF in one of three layouts (classic, modern, compact)."""

from __future__ import annotations

import io

from reportlab.lib.colors import Color, HexColor, white
from reportlab.lib.pagesizes import A4, LETTER
from reportlab.pdfgen.canvas import Canvas

from .model import Invoice, fmt_amount, fmt_date, fmt_qty
from .vendors import BILL_TO

INK = HexColor("#1f2933")
MUTED = HexColor("#616e7c")
RULE = HexColor("#cbd2d9")
SYMBOLS = {"USD": "$", "GBP": "£", "EUR": "€", "CAD": "$"}


def render_pdf(inv: Invoice) -> bytes:
    size = LETTER if inv.vendor.currency == "USD" else A4
    buf = io.BytesIO()
    c = Canvas(buf, pagesize=size, invariant=True)  # invariant: byte-identical output per input
    c.setTitle(f"Invoice {inv.number}")
    c.setAuthor(inv.vendor.name)
    {"classic": _classic, "modern": _modern, "compact": _compact}[inv.vendor.layout](c, inv, size)
    c.showPage()
    c.save()
    return buf.getvalue()


def _money(inv: Invoice, value: object) -> str:
    return fmt_amount(value, inv.vendor.number_format)  # type: ignore[arg-type]


def _pct(inv: Invoice) -> str:
    rate = inv.tax_rate * 100
    return f"{rate.normalize():f}%"


# --- classic: US style, meta block top-right, "Total Due" -------------------------------------


def _classic(c: Canvas, inv: Invoice, size: tuple[float, float]) -> None:
    w, h = size
    v = inv.vendor
    left, right = 50.0, w - 50.0
    y = h - 60
    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 18)
    c.drawString(left, y, v.name)
    c.setFont("Helvetica-Bold", 26)
    c.drawRightString(right, y - 2, "INVOICE")
    c.setFont("Helvetica", 9)
    c.setFillColor(MUTED)
    ly = y - 16
    for line in (*v.address, f"{v.tax_label}: {v.tax_id}", v.email):
        c.drawString(left, ly, line)
        ly -= 12

    meta = [
        ("Invoice Number:", inv.number),
        ("Invoice Date:", fmt_date(inv.invoice_date, v.date_format)),
        ("Due Date:", fmt_date(inv.due_date, v.date_format)),
    ]
    if inv.po_number:
        meta.append(("PO Number:", inv.po_number))
    my = y - 34
    for label, value in meta:
        c.setFont("Helvetica-Bold", 9)
        c.setFillColor(INK)
        c.drawString(right - 190, my, label)
        c.setFont("Helvetica", 9)
        c.drawRightString(right, my, value)
        my -= 14

    by = min(ly, my) - 24
    c.setFont("Helvetica-Bold", 9)
    c.drawString(left, by, "BILL TO")
    c.setFont("Helvetica", 9)
    for i, line in enumerate(BILL_TO):
        c.drawString(left, by - 13 * (i + 1), line)

    ty = by - 80
    cols = (left, right - 200, right - 100, right)
    c.setFont("Helvetica-Bold", 9)
    c.drawString(cols[0], ty, "Description")
    c.drawRightString(cols[1], ty, "Qty")
    c.drawRightString(cols[2], ty, "Unit Price")
    c.drawRightString(cols[3], ty, "Amount")
    c.setStrokeColor(RULE)
    c.line(left, ty - 5, right, ty - 5)
    c.setFont("Helvetica", 9)
    ry = ty - 20
    for li in inv.items:
        c.drawString(cols[0], ry, li.description)
        c.drawRightString(cols[1], ry, fmt_qty(li.qty))
        c.drawRightString(cols[2], ry, _money(inv, li.unit_price))
        c.drawRightString(cols[3], ry, _money(inv, li.amount))
        ry -= 18
    c.line(left, ry + 8, right, ry + 8)

    sym = SYMBOLS[v.currency]
    totals = [
        ("Subtotal", f"{sym}{_money(inv, inv.subtotal)}", False),
        (f"{v.tax_name} ({_pct(inv)})", f"{sym}{_money(inv, inv.tax)}", False),
        ("Total Due", f"{sym}{_money(inv, inv.total)}", True),
    ]
    sy = ry - 12
    for label, value, bold in totals:
        c.setFont("Helvetica-Bold" if bold else "Helvetica", 11 if bold else 9)
        c.drawString(right - 190, sy, label)
        c.drawRightString(right, sy, value)
        sy -= 16
    c.setFont("Helvetica", 8)
    c.setFillColor(MUTED)
    c.drawRightString(right, sy, f"All amounts in {v.currency}")

    fy = 120.0
    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 9)
    c.drawString(left, fy, f"Payment Terms: {v.terms_text}")
    c.setFont("Helvetica", 9)
    for i, line in enumerate(inv.bank_lines):
        c.drawString(left, fy - 14 * (i + 1), line)
    if not inv.bank_lines:
        c.drawString(left, fy - 14, "Please pay online at the client portal or by check.")
    c.setFillColor(MUTED)
    c.drawString(left, 50, "Thank you for your business.")


# --- modern: colour band, labels above values, "Amount due" ------------------------------------


def _modern(c: Canvas, inv: Invoice, size: tuple[float, float]) -> None:
    w, h = size
    v = inv.vendor
    left, right = 40.0, w - 40.0
    band = HexColor("#0b4f6c") if v.key != "VC" else HexColor("#3f6e2a")
    c.setFillColor(band)
    c.rect(0, h - 96, w, 96, stroke=0, fill=1)
    c.setFillColor(white)
    c.setFont("Helvetica-Bold", 20)
    c.drawString(left, h - 48, v.name)
    c.setFont("Helvetica", 9)
    c.drawString(left, h - 66, " · ".join(v.address))
    c.drawString(left, h - 80, f"{v.tax_label} {v.tax_id} · {v.email}")

    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 22)
    c.drawString(left, h - 140, "Invoice")
    meta = [
        ("Invoice #", inv.number),
        ("Issued", fmt_date(inv.invoice_date, v.date_format)),
        ("Due", fmt_date(inv.due_date, v.date_format)),
    ]
    if inv.po_number:
        meta.append(("Purchase Order", inv.po_number))
    x = left
    for label, value in meta:
        c.setFont("Helvetica", 8)
        c.setFillColor(MUTED)
        c.drawString(x, h - 170, label)
        c.setFont("Helvetica-Bold", 10)
        c.setFillColor(INK)
        c.drawString(x, h - 184, value)
        x += 130

    c.setFont("Helvetica", 8)
    c.setFillColor(MUTED)
    c.drawString(left, h - 220, "Billed to")
    c.setFillColor(INK)
    c.setFont("Helvetica", 9)
    for i, line in enumerate(BILL_TO):
        c.drawString(left, h - 234 - 12 * i, line)

    ty = h - 300
    c.setFillColor(HexColor("#eef2f5"))
    c.rect(left, ty - 6, right - left, 20, stroke=0, fill=1)
    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 9)
    cols = (left + 6, right - 190, right - 95, right - 6)
    c.drawString(cols[0], ty, "Item")
    c.drawRightString(cols[1], ty, "Qty")
    c.drawRightString(cols[2], ty, "Rate")
    c.drawRightString(cols[3], ty, "Line Total")
    c.setFont("Helvetica", 9)
    ry = ty - 22
    for li in inv.items:
        c.drawString(cols[0], ry, li.description)
        c.drawRightString(cols[1], ry, fmt_qty(li.qty))
        c.drawRightString(cols[2], ry, _money(inv, li.unit_price))
        c.drawRightString(cols[3], ry, _money(inv, li.amount))
        ry -= 18
    c.setStrokeColor(RULE)
    c.line(left, ry + 8, right, ry + 8)

    sym = SYMBOLS[v.currency]
    sy = ry - 14
    for label, value, bold in (
        ("Net amount", _money(inv, inv.subtotal), False),
        (f"{v.tax_name} {_pct(inv)}", _money(inv, inv.tax), False),
        ("Amount due", f"{sym}{_money(inv, inv.total)} {v.currency}", True),
    ):
        c.setFont("Helvetica-Bold" if bold else "Helvetica", 11 if bold else 9)
        c.drawString(right - 220, sy, label)
        c.drawRightString(cols[3], sy, value)
        sy -= 17

    c.setFont("Helvetica-Bold", 9)
    c.drawString(left, 110, f"Terms: {v.terms_text}")
    c.setFont("Helvetica", 9)
    for i, line in enumerate(inv.bank_lines):
        c.drawString(left, 96 - 13 * i, line)
    c.setFillColor(MUTED)
    c.setFont("Helvetica", 8)
    c.drawString(left, 44, "Questions about this invoice? Reply to the e-mail it came with.")


# --- compact: key/value grid, positions column, "TOTAL <CUR>" ----------------------------------


def _compact(c: Canvas, inv: Invoice, size: tuple[float, float]) -> None:
    w, h = size
    v = inv.vendor
    left, right = 48.0, w - 48.0
    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 14)
    c.drawString(left, h - 56, v.name)
    c.setFont("Helvetica", 8)
    c.setFillColor(MUTED)
    c.drawString(left, h - 70, " · ".join(v.address) + f" · {v.email}")
    c.setStrokeColor(Color(0.2, 0.2, 0.2))
    c.line(left, h - 80, right, h - 80)

    c.setFillColor(INK)
    c.setFont("Helvetica-Bold", 12)
    c.drawString(left, h - 104, "TAX INVOICE")

    rows = [
        ("Inv. No.", inv.number, f"{v.tax_label}", v.tax_id),
        (
            "Date",
            fmt_date(inv.invoice_date, v.date_format),
            "Payment due",
            fmt_date(inv.due_date, v.date_format),
        ),
        ("Order ref", inv.po_number or "-", "Customer", BILL_TO[0]),
    ]
    gy = h - 126
    for l1, v1, l2, v2 in rows:
        c.setFont("Helvetica", 9)
        c.setFillColor(MUTED)
        c.drawString(left, gy, f"{l1}:")
        c.drawString(left + 260, gy, f"{l2}:")
        c.setFillColor(INK)
        c.setFont("Helvetica-Bold", 9)
        c.drawString(left + 70, gy, v1)
        c.drawString(left + 340, gy, v2)
        gy -= 15

    ty = gy - 30
    cols = (left, left + 30, right - 170, right - 85, right)
    c.setFont("Helvetica-Bold", 8)
    c.drawString(cols[0], ty, "Pos")
    c.drawString(cols[1], ty, "Description")
    c.drawRightString(cols[2], ty, "Qty")
    c.drawRightString(cols[3], ty, "Price")
    c.drawRightString(cols[4], ty, "Total")
    c.line(left, ty - 4, right, ty - 4)
    c.setFont("Helvetica", 9)
    ry = ty - 18
    for i, li in enumerate(inv.items, start=1):
        c.drawString(cols[0], ry, str(i))
        c.drawString(cols[1], ry, li.description)
        c.drawRightString(cols[2], ry, fmt_qty(li.qty))
        c.drawRightString(cols[3], ry, _money(inv, li.unit_price))
        c.drawRightString(cols[4], ry, _money(inv, li.amount))
        ry -= 16
    c.line(left, ry + 8, right, ry + 8)

    sy = ry - 10
    for label, value, bold in (
        ("Sub-total", _money(inv, inv.subtotal), False),
        (f"{v.tax_name} {_pct(inv)}", _money(inv, inv.tax), False),
        (f"TOTAL {v.currency}", _money(inv, inv.total), True),
    ):
        c.setFont("Helvetica-Bold" if bold else "Helvetica", 10 if bold else 9)
        c.drawString(right - 170, sy, label)
        c.drawRightString(right, sy, value)
        sy -= 15

    c.setFont("Helvetica", 8)
    c.drawString(left, 90, v.terms_text)
    for i, line in enumerate(inv.bank_lines):
        c.drawString(left, 78 - 11 * i, line)
