"""Parsing of amounts, dates, currencies and identifiers as they appear on invoices."""

from __future__ import annotations

import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation

CURRENCY_CODES = ("USD", "EUR", "GBP", "CAD", "AUD", "CHF", "JPY", "SEK", "NOK", "DKK", "NZD", "INR")
SYMBOLS = {"£": "GBP", "€": "EUR", "$": "USD", "¥": "JPY", "₹": "INR"}

_US = re.compile(r"^\d{1,3}(,\d{3})+(\.\d{1,2})?$|^\d+\.\d{1,2}$")
_EU = re.compile(r"^\d{1,3}(\.\d{3})+(,\d{1,2})?$|^\d+,\d{1,2}$")
_INT = re.compile(r"^\d{1,3}(,\d{3})*$|^\d+$")
_STRIP = re.compile(r"[£€$¥₹\s]|(?i:\b(?:usd|eur|gbp|cad|aud|chf)\b)")


def parse_amount(text: str, prefer: str | None = None) -> Decimal | None:
    """'$1,234.50' → 1234.50; '1.234,50' → 1234.50; '1,234' → 1234. None if not an amount."""
    t = _STRIP.sub("", text).strip().rstrip(".:")
    t = t.replace("O", "0") if re.fullmatch(r"[\dO.,]+", t) else t  # common OCR slip
    neg = t.startswith("-") or (t.startswith("(") and t.endswith(")"))
    t = t.strip("-()")
    if not t or not re.search(r"\d", t):
        return None
    try:
        if _US.match(t) and not (prefer == "eu" and _EU.match(t)):
            value = Decimal(t.replace(",", ""))
        elif _EU.match(t):
            value = Decimal(t.replace(".", "").replace(",", "."))
        elif _INT.match(t):
            value = Decimal(t.replace(",", ""))
        else:
            return None
    except InvalidOperation:
        return None
    return -value if neg else value


def amount_style(text: str) -> str | None:
    t = _STRIP.sub("", text).strip()
    if re.fullmatch(r"\d{1,3}(\.\d{3})*,\d{2}", t):
        return "eu"
    if re.fullmatch(r"\d{1,3}(,\d{3})*\.\d{2}", t):
        return "us"
    return None


def is_amount_token(text: str) -> bool:
    t = _STRIP.sub("", text).strip()
    return bool(re.fullmatch(r"-?\(?\d[\d.,]*\d\)?|\d", t)) and parse_amount(text) is not None


def money(value: Decimal) -> str:
    return str(value.quantize(Decimal("0.01")))


def qty_str(value: Decimal) -> str:
    v = value.normalize()
    return f"{v:f}" if v == v.to_integral() else str(value)


MONTHS = {
    m: i + 1
    for i, names in enumerate(
        [
            ("jan", "january"),
            ("feb", "february"),
            ("mar", "march"),
            ("apr", "april"),
            ("may",),
            ("jun", "june"),
            ("jul", "july"),
            ("aug", "august"),
            ("sep", "sept", "september"),
            ("oct", "october"),
            ("nov", "november"),
            ("dec", "december"),
        ]
    )
    for m in names
}

_DATE_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\b(\d{4})-(\d{1,2})-(\d{1,2})\b"), "ymd"),
    (re.compile(r"\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b"), "dmy"),
    (re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b"), "slash"),
    (re.compile(r"\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b"), "mdy_name"),
    (re.compile(r"\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b"), "dmy_name"),
]


def find_date(text: str) -> tuple[date, str] | None:
    """The first date in the text and the substring it came from."""
    best: tuple[int, date, str] | None = None
    for pattern, kind in _DATE_PATTERNS:
        for m in pattern.finditer(text):
            d = _to_date(m.groups(), kind)
            if d and (best is None or m.start() < best[0]):
                best = (m.start(), d, m.group(0))
    return (best[1], best[2]) if best else None


def _to_date(g: tuple[str | None, ...], kind: str) -> date | None:
    try:
        a, b, c = (x or "" for x in g)
        if kind == "ymd":
            return date(int(a), int(b), int(c))
        if kind == "dmy":
            return date(int(c), int(b), int(a))
        if kind == "slash":
            # US month/day unless the first number cannot be a month.
            m, d = (int(a), int(b)) if int(a) <= 12 else (int(b), int(a))
            return date(int(c), m, d)
        if kind == "mdy_name":
            month = MONTHS.get(a.lower())
            return date(int(c), month, int(b)) if month else None
        if kind == "dmy_name":
            month = MONTHS.get(b.lower())
            return date(int(c), month, int(a)) if month else None
    except ValueError:
        return None
    return None


def parse_iso(value: str) -> date | None:
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError:
        return None


IBAN = re.compile(r"\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?)\b")


def iban_valid(raw: str) -> bool:
    s = raw.replace(" ", "").upper()
    if not re.fullmatch(r"[A-Z]{2}\d{2}[A-Z0-9]{10,30}", s):
        return False
    rearranged = s[4:] + s[:4]
    digits = "".join(str(int(ch, 36)) for ch in rearranged)
    return int(digits) % 97 == 1


def normalise_text(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()
