"""Field-level accuracy against the seed set's ground truth.

    python -m app.evaluate <generator output dir> [--markdown out.md]

A header field is correct when it equals the ground truth after normalisation (amounts compared
as numbers, text case- and whitespace-insensitive, IDs ignoring spaces). A line item is correct
when its quantity, unit price and amount match and its description is ≥ 90% similar.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from rapidfuzz import fuzz

from .pipeline import extract
from .providers.base import ExtractionProvider
from .providers.mock import MockProvider
from .schema import FIELD_NAMES, ExtractionResult

AMOUNT_FIELDS = {"subtotal", "tax", "total"}
ID_FIELDS = {"vendorTaxId", "invoiceNumber", "poNumber", "bankAccount"}


def _dec(v: Any) -> Decimal | None:
    try:
        return Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None


def field_matches(name: str, got: Any, want: Any) -> bool:
    if want is None or got is None:
        return want is None and got is None
    if name in AMOUNT_FIELDS:
        return _dec(got) == _dec(want)
    if isinstance(want, bool):
        return got is want
    g, w = str(got), str(want)
    if name in ID_FIELDS:
        return re.sub(r"\s", "", g).upper() == re.sub(r"\s", "", w).upper()
    return re.sub(r"\s+", " ", g).strip().casefold() == re.sub(r"\s+", " ", w).strip().casefold()


def line_matches(got: dict[str, Any], want: dict[str, Any]) -> bool:
    return (
        _dec(got.get("qty")) == _dec(want["qty"])
        and _dec(got.get("unitPrice")) == _dec(want["unitPrice"])
        and _dec(got.get("amount")) == _dec(want["amount"])
        and fuzz.ratio(str(got.get("description", "")).casefold(), want["description"].casefold()) >= 90
    )


@dataclass
class DocScore:
    key: str
    kind: str
    correct: int
    total: int
    lines_correct: int
    lines_total: int
    wrong: list[str] = field(default_factory=list)
    ms: int = 0


def score(result: ExtractionResult, expected: dict[str, Any], key: str) -> DocScore:
    got = result.model_dump(by_alias=True)
    fields = got["fields"]
    wrong = [n for n in FIELD_NAMES if not field_matches(n, fields[n]["value"], expected[n])]
    got_lines = [{k: v["value"] for k, v in li.items() if k != "bbox"} for li in got["lineItems"]]
    want_lines = expected["lineItems"]
    lines_ok = sum(
        1 for i, w in enumerate(want_lines) if i < len(got_lines) and line_matches(got_lines[i], w)
    )
    if len(got_lines) != len(want_lines):
        wrong.append(f"lineItems({len(got_lines)}/{len(want_lines)})")
    return DocScore(
        key=key,
        kind=result.document.kind,
        correct=len(FIELD_NAMES) - len([w for w in wrong if not w.startswith("lineItems")]),
        total=len(FIELD_NAMES),
        lines_correct=lines_ok,
        lines_total=len(want_lines),
        wrong=wrong,
        ms=result.extraction_ms,
    )


def evaluate(
    out_dir: Path, provider: ExtractionProvider | None = None, keys: set[str] | None = None
) -> list[DocScore]:
    provider = provider or MockProvider()
    manifest = json.loads((out_dir / "manifest.json").read_text())
    scores = []
    for entry in manifest["invoices"]:
        if keys is not None and entry["key"] not in keys:
            continue
        data = (out_dir / "files" / entry["file"]).read_bytes()
        result = extract(data, entry["mime"], provider)
        scores.append(score(result, entry["expected"], entry["key"]))
    return scores


def summary(scores: list[DocScore]) -> dict[str, Any]:
    by_kind: dict[str, list[DocScore]] = defaultdict(list)
    for s in scores:
        by_kind["pdf" if s.kind == "text" else "scanned"].append(s)
    by_kind["all"] = scores

    def pct(a: int, b: int) -> float:
        return round(100 * a / b, 1) if b else 0.0

    rows = {}
    for kind, group in by_kind.items():
        rows[kind] = {
            "documents": len(group),
            "fieldAccuracy": pct(sum(s.correct for s in group), sum(s.total for s in group)),
            "lineItemAccuracy": pct(sum(s.lines_correct for s in group), sum(s.lines_total for s in group)),
            "avgMs": round(sum(s.ms for s in group) / len(group)) if group else 0,
        }
    per_field: dict[str, int] = defaultdict(int)
    for s in scores:
        for w in s.wrong:
            per_field[w.split("(")[0]] += 1
    return {"rows": rows, "errorsByField": dict(sorted(per_field.items()))}


def markdown(scores: list[DocScore], title: str) -> str:
    s = summary(scores)
    lines = [
        f"## {title}",
        "",
        "| Documents | Count | Field accuracy (13 header fields) | Line-item accuracy | Avg extraction time |",
        "|---|---|---|---|---|",
    ]
    names = {"pdf": "Text PDFs", "scanned": "Scanned images (OCR)", "all": "All"}
    for kind in ("pdf", "scanned", "all"):
        r = s["rows"].get(kind)
        if r:
            lines.append(
                f"| {names[kind]} | {r['documents']} | {r['fieldAccuracy']}% | {r['lineItemAccuracy']}% | {r['avgMs']} ms |"
            )
    if s["errorsByField"]:
        lines += ["", "Misread fields: " + ", ".join(f"`{k}` ×{v}" for k, v in s["errorsByField"].items())]
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("dir", type=Path)
    parser.add_argument("--markdown", type=Path)
    parser.add_argument("--title", default="Mock extractor on the seed set")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    scores = evaluate(args.dir)
    if args.verbose:
        for sc in scores:
            print(
                f"{sc.key:6} {sc.kind:8} {sc.correct}/{sc.total} lines {sc.lines_correct}/{sc.lines_total} {sc.ms}ms {sc.wrong}"
            )
    md = markdown(scores, args.title)
    print(md)
    if args.markdown:
        args.markdown.write_text(md)


if __name__ == "__main__":
    main()
