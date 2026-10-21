from datetime import date
from decimal import Decimal

import pytest

from app.parsing import find_date, iban_valid, parse_amount


@pytest.mark.parametrize(
    ("text", "prefer", "expected"),
    [
        ("$1,234.50", None, "1234.50"),
        ("£996.00", None, "996.00"),
        ("1.234,50", None, "1234.50"),
        ("240,00", None, "240.00"),
        ("1,600", None, "1600"),
        ("12", None, "12"),
        ("(45.10)", None, "-45.10"),
        ("1.180,00", "eu", "1180.00"),
        ("EUR", None, None),
        ("19%", None, None),
        ("abc", None, None),
    ],
)
def test_parse_amount(text: str, prefer: str | None, expected: str | None) -> None:
    got = parse_amount(text, prefer)
    assert (str(got) if got is not None else None) == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Sep 16, 2026", date(2026, 9, 16)),
        ("16 October 2026", date(2026, 10, 16)),
        ("18.10.2026", date(2026, 10, 18)),
        ("2026-10-18", date(2026, 10, 18)),
        ("10/18/2026", date(2026, 10, 18)),
        ("18/10/2026", date(2026, 10, 18)),
        ("Issued 3 Sept 2026 to", date(2026, 9, 3)),
    ],
)
def test_find_date(text: str, expected: date) -> None:
    hit = find_date(text)
    assert hit is not None and hit[0] == expected


def test_find_date_rejects_impossible_dates() -> None:
    assert find_date("31.02.2026") is None
    assert find_date("no date here") is None


def test_iban_checksum() -> None:
    assert iban_valid("GB29 NWBK 6016 1331 9268 19")
    assert iban_valid("DE89370400440532013000")
    assert not iban_valid("GB71 MIDL 4005 1572 8803 14")


def test_amount_is_decimal_not_float() -> None:
    assert parse_amount("0.10") + parse_amount("0.20") == Decimal("0.30")  # type: ignore[operator]
