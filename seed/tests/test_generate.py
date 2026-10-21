from collections import Counter
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

import pytest

from invoicegen.generate import generate

ANCHOR = date(2026, 10, 21)


@pytest.fixture(scope="module")
def manifest(tmp_path_factory: pytest.TempPathFactory) -> dict:
    out = tmp_path_factory.mktemp("gen")
    m = generate(out, ANCHOR, pending_dir=out / "pending")
    m["_out"] = out
    return m


def test_counts_and_groups(manifest: dict) -> None:
    inv = manifest["invoices"]
    assert len(inv) == 40
    assert Counter(e["group"] for e in inv) == {"history": 30, "pending": 10}
    assert len(list((manifest["_out"] / "pending").iterdir())) == 10
    assert len({e["vendorKey"] for e in inv}) == 8
    assert Counter(e["layout"] for e in inv).keys() == {"classic", "modern", "compact"}


def test_spec_scenarios_are_present(manifest: dict) -> None:
    tags = Counter(t for e in manifest["invoices"] for t in e["scenarios"])
    assert sum(e["scanned"] for e in manifest["invoices"]) == 5
    assert tags["exact_duplicate"] + tags["number_duplicate"] + tags["fuzzy_duplicate"] == 3
    assert tags["math_line_sum"] + tags["math_total"] == 2
    assert tags["bank_changed"] == 1
    assert tags["huge_total"] == 1


def test_exact_duplicate_is_byte_identical(manifest: dict) -> None:
    by_key = {e["key"]: e for e in manifest["invoices"]}
    dup = by_key["NW-5"]
    assert dup["sha256"] == by_key[dup["exactCopyOf"]]["sha256"]
    assert dup["order"] > by_key["NW-2"]["order"]
    # Every other file is unique.
    hashes = Counter(e["sha256"] for e in manifest["invoices"])
    assert sum(1 for c in hashes.values() if c > 1) == 1


def test_math_is_consistent_except_for_math_scenarios(manifest: dict) -> None:
    for e in manifest["invoices"]:
        x = e["expected"]
        lines = sum(Decimal(li["amount"]) for li in x["lineItems"])
        for li in x["lineItems"]:
            assert Decimal(li["qty"]) * Decimal(li["unitPrice"]) == Decimal(li["amount"])
        sums_ok = lines == Decimal(x["subtotal"])
        total_ok = Decimal(x["subtotal"]) + Decimal(x["tax"]) == Decimal(x["total"])
        assert sums_ok == ("math_line_sum" not in e["scenarios"]), e["key"]
        assert total_ok == ("math_total" not in e["scenarios"]), e["key"]


def test_duplicates_and_huge_total_relationships(manifest: dict) -> None:
    by_key = {e["key"]: e for e in manifest["invoices"]}
    qd1, qd4 = by_key["QD-1"]["expected"], by_key["QD-4"]["expected"]
    assert qd1["invoiceNumber"] == qd4["invoiceNumber"] and by_key["QD-4"]["scanned"]
    cs4, cs5 = by_key["CS-4"]["expected"], by_key["CS-5"]["expected"]
    assert cs4["total"] == cs5["total"] and cs4["invoiceNumber"] != cs5["invoiceNumber"]
    gap = date.fromisoformat(cs5["invoiceDate"]) - date.fromisoformat(cs4["invoiceDate"])
    assert timedelta(0) < gap <= timedelta(days=7)
    assert by_key["CS-4"]["order"] < by_key["CS-5"]["order"]
    assert Decimal(by_key["OR-5"]["expected"]["total"]) > 3 * Decimal("720")
    assert by_key["BP-5"]["expected"]["bankAccount"] != by_key["BP-1"]["expected"]["bankAccount"]
    assert by_key["NW-4"]["expected"]["poNumber"] is None


def test_dates_are_sane(manifest: dict) -> None:
    for e in manifest["invoices"]:
        x = e["expected"]
        assert date.fromisoformat(x["invoiceDate"]) <= ANCHOR
        assert date.fromisoformat(x["dueDate"]) >= date.fromisoformat(x["invoiceDate"])
    orders = [e["receivedDaysAgo"] for e in manifest["invoices"]]
    assert orders == sorted(orders, reverse=True)


def test_output_is_deterministic(tmp_path: Path, manifest: dict) -> None:
    again = generate(tmp_path, ANCHOR)
    assert [e["sha256"] for e in again["invoices"]] == [e["sha256"] for e in manifest["invoices"]]
