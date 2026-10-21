"""Layout heuristics shared by the mock extractor and the LLM providers.

A field is found from its label: the value is either the rest of the label's text run ("Tax ID:
84-2913377"), the next text run on the same line ("Invoice Date:      Sep 16, 2026"), or the
text directly below the label, in the label's column ("Issued" / "16 October 2026").
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from decimal import Decimal

from rapidfuzz import fuzz

from .documents import Document, Line, Word
from .schema import BBox

LABELS: dict[str, list[str]] = {
    "invoiceNumber": [
        r"invoice\s*(?:number|no\.?|num\.?|#)",
        r"inv\.?\s*(?:no\.?|#|number)",
        r"invoice\s*id",
        r"bill\s*(?:no\.?|number)",
    ],
    "invoiceDate": [
        r"invoice\s*date",
        r"date\s*of\s*issue",
        r"issue\s*date",
        r"issued(?:\s*on)?",
        r"(?<!due\s)(?<!payment\s)\bdate\b",
    ],
    "dueDate": [r"due\s*date", r"payment\s*due", r"due\s*by", r"\bdue\b"],
    "poNumber": [
        r"p\.?\s?o\.?\s*(?:number|no\.?|#)",
        r"purchase\s*order(?:\s*(?:number|no\.?|#))?",
        r"order\s*ref(?:erence)?\.?",
    ],
    "vendorTaxId": [
        r"tax\s*id",
        r"vat\s*(?:no\.?|number|id|reg(?:istration)?\.?\s*no\.?)",
        r"ust-?\s?id-?\s?nr\.?",
        r"gst/hst\s*(?:no\.?|#)",
        r"gst\s*(?:no\.?|#)",
        r"\babn\b",
        r"\bein\b",
    ],
    "paymentTerms": [r"payment\s*terms", r"\bterms\b"],
}

SUBTOTAL = re.compile(r"sub-?\s?total|net\s*amount|net\s*total|total\s*net|amount\s*before\s*tax", re.I)
TAX = re.compile(
    r"(?:sales\s*)?\btax\b(?!\s*(?:id|invoice))|\bvat\b(?!\s*(?:no|id|number|reg))|\b[gh]st\b(?!\s*(?:no|/))",
    re.I,
)
TOTAL_STRONG = re.compile(r"total\s*due|amount\s*due|balance\s*due|grand\s*total|total\s*payable", re.I)
TOTAL_WEAK = re.compile(r"\btotal\b", re.I)
TITLE = re.compile(r"^(?:tax\s+)?invoice$|^invoice\s*/|^rechnung", re.I)
COMPANY_SUFFIX = re.compile(
    r"\b(?:ltd|limited|inc|llc|llp|gmbh|co|corp|corporation|plc|ag|sa|bv|pty)\b\.?$", re.I
)
HEADER_WORDS = {
    "description",
    "item",
    "items",
    "qty",
    "quantity",
    "price",
    "rate",
    "amount",
    "total",
    "pos",
    "hours",
    "unit",
}
TERMS_PATTERNS = [
    re.compile(r"payment\s+within\s+\d+\s+days", re.I),
    re.compile(r"\bnet\s?\d{1,3}\b", re.I),
    re.compile(r"due\s+on\s+receipt", re.I),
    re.compile(r"\b\d{1,3}\s+days\b", re.I),
]

ALL_LABELS = [re.compile(p, re.I) for ps in LABELS.values() for p in ps] + [SUBTOTAL, TOTAL_STRONG]


@dataclass
class Candidate:
    text: str
    words: list[Word]
    line: Line
    how: str  # same-run | next-run | below | pattern

    @property
    def conf_words(self) -> float:
        return min((w.conf for w in self.words), default=1.0)


def bbox_of(words: Iterable[Word]) -> BBox | None:
    ws = list(words)
    if not ws:
        return None
    return BBox(
        page=ws[0].page,
        x0=round(min(w.x0 for w in ws), 4),
        y0=round(min(w.y0 for w in ws), 4),
        x1=round(max(w.x1 for w in ws), 4),
        y1=round(max(w.y1 for w in ws), 4),
    )


def _spans(line: Line) -> list[tuple[int, int]]:
    spans, pos = [], 0
    for w in line.words:
        spans.append((pos, pos + len(w.text)))
        pos += len(w.text) + 1
    return spans


def _words_in(line: Line, start: int, end: int) -> list[int]:
    return [i for i, (a, b) in enumerate(_spans(line)) if a < end and b > start]


def _starts_with_label(words: list[Word]) -> bool:
    text = " ".join(w.text for w in words)
    return any(p.match(text) for p in ALL_LABELS)


def _cut(words: list[Word]) -> list[Word]:
    """Stops a value at an inline separator ("GB 284 6612 09 · accounts@…")."""
    out = []
    for w in words:
        if w.text in {"·", "|", "•", "-", "–", "—"}:  # OCR reads "·" as "-"
            break
        out.append(w)
    return out


def label_candidates(doc: Document, field: str) -> list[Candidate]:
    """Values next to or below every occurrence of the field's labels, best placements first."""
    found: list[tuple[int, int, Candidate]] = []
    for prio, pattern in enumerate(re.compile(p, re.I) for p in LABELS[field]):
        for li, line in enumerate(doc.lines):
            for m in pattern.finditer(line.text):
                idx = _words_in(line, m.start(), m.end())
                if not idx:
                    continue
                last = idx[-1]
                # The label must end at a word boundary (or a colon).
                tail = line.words[last].text
                consumed = m.end() - _spans(line)[last][0]
                if consumed < len(tail.rstrip(":")):
                    continue
                for cand in _values_after(doc, li, line, idx[0], last):
                    found.append((prio, len(found), cand))
    found.sort(key=lambda t: (t[0], t[1]))
    return [c for _, _, c in found]


def _values_after(doc: Document, li: int, line: Line, first: int, last: int) -> list[Candidate]:
    out: list[Candidate] = []
    segments = line.segments()
    seg_i = next(i for i, s in enumerate(segments) if line.words[last] in s)
    seg = segments[seg_i]
    rest = _cut(seg[seg.index(line.words[last]) + 1 :])
    if rest:
        out.append(Candidate(" ".join(w.text for w in rest), rest, line, "same-run"))
    elif seg_i + 1 < len(segments) and not _starts_with_label(segments[seg_i + 1]):
        nxt = _cut(segments[seg_i + 1])
        if nxt:
            out.append(Candidate(" ".join(w.text for w in nxt), nxt, line, "next-run"))
    # Below, in the label's column: from the label's left edge to the next text run on its line.
    label_x0 = line.words[first].x0
    right = segments[seg_i + 1][0].x0 if seg_i + 1 < len(segments) else 1.0
    lines = doc.lines
    for below in lines[li + 1 : li + 3]:
        if below.page != line.page or below.y0 - line.y1 > 2.5 * line.height:
            break
        col = [w for w in below.words if w.x0 >= label_x0 - 0.012 and w.x0 < right - 0.005]
        if col:
            col = _cut(col)
            out.append(Candidate(" ".join(w.text for w in col), col, below, "below"))
            break
    return out


def first_valid(
    candidates: list[Candidate], parse: Callable[[Candidate], object | None]
) -> tuple[Candidate, object] | None:
    for c in candidates:
        value = parse(c)
        if value is not None:
            return c, value
    return None


def amount_tokens(line: Line) -> list[Word]:
    from .parsing import is_amount_token

    return [w for w in line.words if is_amount_token(w.text) and not w.text.endswith("%")]


def table_header(doc: Document) -> Line | None:
    for line in doc.lines:
        tokens = {re.sub(r"[^a-z]", "", w.text.lower()) for w in line.words}
        if len(tokens & HEADER_WORDS) >= 3 and not any(c.isdigit() for c in line.text):
            return line
    return None


def similar(a: str, b: str) -> float:
    return fuzz.token_set_ratio(a.casefold(), b.casefold()) / 100


def to_decimal(value: object) -> Decimal | None:
    return value if isinstance(value, Decimal) else None
