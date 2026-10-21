"""Writes the demo invoices, their ground truth and the vendor master.

    python -m invoicegen --out output --anchor 2026-10-21 [--pending-dir ../inbox-drop/pending]

Output layout:
    <out>/files/<KEY>.<pdf|png|jpg>   one file per invoice (40)
    <out>/manifest.json               ground truth + scenario tags + arrival order
    <out>/vendors.json                the vendor master (7 of the 8 vendors)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import shutil
from datetime import date
from pathlib import Path
from typing import Any

from .model import Invoice
from .plan import build_plan, vendor_master
from .render import render_pdf
from .scan import scan

# Image format per scanned invoice: a mix of PNG and JPEG, as phone/scanner apps produce.
SCAN_FORMATS = {"BP-3": "PNG", "HF-2": "JPEG", "QD-4": "PNG", "ML-5": "JPEG", "VC-4": "PNG"}


def generate(out: Path, anchor: date, seed: int = 7, pending_dir: Path | None = None) -> dict[str, Any]:
    files = out / "files"
    if files.exists():
        shutil.rmtree(files)
    files.mkdir(parents=True)
    rng = random.Random(seed * 1009)

    invoices = build_plan(anchor, seed)
    by_key = {i.key: i for i in invoices}
    blobs: dict[str, tuple[str, bytes]] = {}
    for inv in sorted(invoices, key=lambda i: i.key):
        if inv.exact_copy_of:
            continue
        pdf = render_pdf(inv)
        if inv.scanned:
            fmt = SCAN_FORMATS.get(inv.key, "PNG")
            blobs[inv.key] = ("png" if fmt == "PNG" else "jpg", scan(pdf, rng, fmt))
        else:
            blobs[inv.key] = ("pdf", pdf)
    for inv in invoices:
        if inv.exact_copy_of:
            blobs[inv.key] = blobs[inv.exact_copy_of]

    entries = []
    for order, inv in enumerate(invoices):
        ext, data = blobs[inv.key]
        name = f"{inv.key}.{ext}"
        (files / name).write_bytes(data)
        entries.append(_entry(inv, order, name, ext, data))
        if pending_dir is not None and inv.group == "pending":
            pending_dir.mkdir(parents=True, exist_ok=True)
            (pending_dir / _pending_name(inv, ext)).write_bytes(data)

    manifest = {
        "anchor": anchor.isoformat(),
        "seed": seed,
        "count": len(entries),
        "invoices": entries,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (out / "vendors.json").write_text(json.dumps(_vendors(), indent=2) + "\n")
    assert len({e["key"] for e in entries}) == 40 and by_key
    return manifest


def _pending_name(inv: Invoice, ext: str) -> str:
    safe = inv.number.replace("/", "-").replace(" ", "-")
    return f"{inv.vendor.key.lower()}-{safe}.{ext}"


def _entry(inv: Invoice, order: int, name: str, ext: str, data: bytes) -> dict[str, Any]:
    return {
        "key": inv.key,
        "order": order,
        "file": name,
        "mime": {"pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg"}[ext],
        "sha256": hashlib.sha256(data).hexdigest(),
        "group": inv.group,
        "source": inv.source,
        "senderEmail": inv.vendor.email if inv.source == "email" else None,
        "receivedDaysAgo": inv.received_days_ago,
        "layout": inv.vendor.layout,
        "scanned": inv.scanned,
        "scenarios": inv.scenarios,
        "duplicateOf": inv.duplicate_of,
        "exactCopyOf": inv.exact_copy_of,
        "vendorKey": inv.vendor.key,
        "vendorInMaster": inv.vendor.in_master,
        "expected": inv.ground_truth(),
    }


def _vendors() -> list[dict[str, Any]]:
    return [
        {
            "key": v.key,
            "name": v.name,
            "aliases": list(v.aliases),
            "taxId": v.tax_id,
            "bankAccount": v.bank_account,
            "requiresPo": v.requires_po,
            "avgTotal": str(v.avg_total),
            "currency": v.currency,
            "email": v.email,
        }
        for v in vendor_master()
    ]


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--out", type=Path, default=Path("output"))
    parser.add_argument("--anchor", type=date.fromisoformat, default=date.today())
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--pending-dir", type=Path, default=None)
    args = parser.parse_args()
    if args.pending_dir is not None and args.pending_dir.exists():
        for old in args.pending_dir.iterdir():
            if old.is_file() and old.name != ".gitkeep":
                old.unlink()
    manifest = generate(args.out, args.anchor, args.seed, args.pending_dir)
    history = sum(1 for e in manifest["invoices"] if e["group"] == "history")
    print(
        f"Wrote {manifest['count']} invoices to {args.out}/files "
        f"({history} history, {manifest['count'] - history} pending), anchor {manifest['anchor']}"
    )


if __name__ == "__main__":
    main()
