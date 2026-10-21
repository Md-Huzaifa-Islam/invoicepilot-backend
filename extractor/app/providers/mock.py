"""The default, key-free extractor: deterministic labels + layout heuristics.

Confidence reflects how a value was found (label on the same line beats a value found by
pattern only), the OCR confidence of the words it came from, and cross-checks: when the line
items add up to the subtotal and subtotal + tax = total, the amounts are almost certainly read
right. A field that cannot be found gets confidence 0, which always routes to human review.
"""

from __future__ import annotations

import re
from decimal import Decimal

from ..documents import Document, Line, Word
from ..heuristics import (
    COMPANY_SUFFIX,
    SUBTOTAL,
    TAX,
    TERMS_PATTERNS,
    TITLE,
    TOTAL_STRONG,
    TOTAL_WEAK,
    Candidate,
    amount_tokens,
    bbox_of,
    first_valid,
    label_candidates,
    table_header,
)
from ..parsing import (
    CURRENCY_CODES,
    IBAN,
    SYMBOLS,
    amount_style,
    find_date,
    iban_valid,
    money,
    parse_amount,
    qty_str,
)
from ..schema import Fields, FieldValue, LineItem

BASE = {"same-run": 0.96, "next-run": 0.95, "below": 0.93, "pattern": 0.85}
ABSENT_CONF = 0.92


class MockProvider:
    name = "mock"

    def extract(self, doc: Document) -> tuple[Fields, list[LineItem], list[str]]:
        return HeuristicExtraction(doc).run()


class HeuristicExtraction:
    def __init__(self, doc: Document) -> None:
        self.doc = doc
        self.warnings: list[str] = []
        styles = [amount_style(w.text) for w in doc.words]
        self.style = "eu" if styles.count("eu") > styles.count("us") else "us"
        header = table_header(doc)
        self.header = header
        self.body_top = header.y1 if header else 0.35

    # -- helpers ----------------------------------------------------------------------------

    def _conf(self, base: float, words: list[Word]) -> float:
        ocr = min((w.conf for w in words), default=1.0)
        factor = 1.0 if all(w.conf >= 0.999 for w in words) else 0.6 + 0.4 * ocr
        return round(max(0.0, min(1.0, base * factor)), 3)

    def _field(self, value: str | bool | None, cand: Candidate | None, base: float) -> FieldValue:
        if cand is None:
            return FieldValue(value=value, confidence=round(base, 3))
        return FieldValue(
            value=value,
            confidence=self._conf(base, cand.words),
            source_text=cand.line.text,
            bbox=bbox_of(cand.words),
        )

    def _missing(self, name: str) -> FieldValue:
        self.warnings.append(f"{name} not found")
        return FieldValue(value=None, confidence=0.0)

    def _amount(self, text: str) -> Decimal | None:
        return parse_amount(text, prefer=self.style)

    # -- fields -----------------------------------------------------------------------------

    def run(self) -> tuple[Fields, list[LineItem], list[str]]:
        items = self.line_items()
        subtotal, tax, total = self.totals()
        self._cross_check(items, subtotal, tax, total)
        bank_present, bank_account = self.bank()
        fields = Fields(
            vendor_name=self.vendor_name(),
            vendor_tax_id=self.labelled("vendorTaxId", self._tax_id),
            invoice_number=self.labelled("invoiceNumber", self._invoice_number),
            invoice_date=self.labelled("invoiceDate", self._date),
            due_date=self.labelled("dueDate", self._date),
            currency=self.currency(),
            subtotal=subtotal,
            tax=tax,
            total=total,
            po_number=self.po_number(),
            payment_terms=self.payment_terms(),
            bank_details_present=bank_present,
            bank_account=bank_account,
        )
        return fields, items, self.warnings

    def labelled(self, name: str, parse: object) -> FieldValue:
        hit = first_valid(label_candidates(self.doc, name), parse)  # type: ignore[arg-type]
        if hit is None:
            return self._missing(name)
        cand, value = hit
        return self._field(str(value), cand, BASE[cand.how])

    @staticmethod
    def _tax_id(c: Candidate) -> str | None:
        text = c.text.strip(" :")
        if len(text) < 5 or not re.search(r"\d{3}", text) or "@" in text:
            return None
        return text

    @staticmethod
    def _invoice_number(c: Candidate) -> str | None:
        text = c.text.strip(" :#")
        if not re.search(r"\d", text) or len(text) > 30 or find_date(text):
            return None
        return text

    @staticmethod
    def _date(c: Candidate) -> str | None:
        hit = find_date(c.text)
        return hit[0].isoformat() if hit else None

    def vendor_name(self) -> FieldValue:
        best: tuple[float, list[Word], Line] | None = None
        for line in self.doc.lines:
            if line.page != 0 or line.y0 > 0.22:
                continue
            for seg in line.segments():
                text = " ".join(w.text for w in seg)
                if TITLE.match(text) or len(text) < 4 or "@" in text or not re.search(r"[A-Za-z]{3}", text):
                    continue
                height = sum(w.height for w in seg) / len(seg)
                if best is None or height > best[0] * 1.08:
                    best = (height, seg, line)
        if best is None:
            return self._missing("vendorName")
        _, seg, line = best
        text = " ".join(w.text for w in seg)
        # The largest text at the top is the letterhead; a legal suffix (Ltd, Inc., GmbH) makes it surer.
        base = 0.95 if COMPANY_SUFFIX.search(text) else 0.88
        return self._field(text, Candidate(text, seg, line, "pattern"), base)

    def currency(self) -> FieldValue:
        total_lines = [
            line for line in self.doc.lines if TOTAL_STRONG.search(line.text) or TOTAL_WEAK.search(line.text)
        ]
        for lines, base in ((total_lines, 0.97), (self.doc.lines, 0.93)):
            for line in lines:
                for w in line.words:
                    code = w.text.strip(".,:()").upper()
                    if code in CURRENCY_CODES:
                        return self._field(code, Candidate(code, [w], line, "pattern"), base)
        for line in self.doc.lines:
            for w in line.words:
                for sym, code in SYMBOLS.items():
                    if w.text.startswith(sym):
                        base = 0.6 if sym == "$" else 0.9  # "$" is also CAD, AUD, …
                        return self._field(code, Candidate(code, [w], line, "pattern"), base)
        return self._missing("currency")

    def totals(self) -> tuple[FieldValue, FieldValue, FieldValue]:
        sub = tax = total = None
        strong_total = False
        for line in self.doc.lines:
            if line.y0 < self.body_top or (self.header is not None and line is self.header):
                continue
            amounts = amount_tokens(line)
            if not amounts:
                continue
            label_text = " ".join(w.text for w in line.words if w not in amounts)
            cand = Candidate(amounts[-1].text, [amounts[-1]], line, "same-run")
            if SUBTOTAL.search(label_text):
                sub = sub or cand
            elif TOTAL_STRONG.search(label_text):
                if not strong_total:
                    total, strong_total = cand, True
            elif TOTAL_WEAK.search(label_text) and not strong_total:
                total = cand
            elif TAX.search(label_text):
                tax = tax or cand

        def fv(c: Candidate | None, name: str) -> FieldValue:
            if c is None:
                return self._missing(name)
            value = self._amount(c.text)
            if value is None:
                return self._missing(name)
            return self._field(money(value), c, 0.9)

        return fv(sub, "subtotal"), fv(tax, "tax"), fv(total, "total")

    def _cross_check(
        self, items: list[LineItem], sub: FieldValue, tax: FieldValue, total: FieldValue
    ) -> None:
        def dec(f: FieldValue) -> Decimal | None:
            return Decimal(str(f.value)) if isinstance(f.value, str) else None

        s, t, tot = dec(sub), dec(tax), dec(total)
        lines_sum = sum(
            (Decimal(str(i.amount.value)) for i in items if isinstance(i.amount.value, str)), Decimal(0)
        )
        cent = Decimal("0.011")
        sums_agree = bool(items) and s is not None and abs(lines_sum - s) < cent
        total_agrees = s is not None and t is not None and tot is not None and abs(s + t - tot) < cent
        # Arithmetic agreement is strong evidence the digits were read right (OCR included).
        if total_agrees:
            for f in (sub, tax, total):
                f.confidence = max(f.confidence, 0.97)
        if sums_agree:
            sub.confidence = max(sub.confidence, 0.97)

    def po_number(self) -> FieldValue:
        def parse(c: Candidate) -> str | None:
            text = c.text.strip(" :#")
            if text in {"-", "–", "—", "n/a", "N/A", "none", "None"}:
                return "-"
            return text if re.search(r"\d", text) and len(text) <= 30 else None

        hit = first_valid(label_candidates(self.doc, "poNumber"), parse)
        ocr = any(p.ocr for p in self.doc.pages)
        if hit is None:
            return FieldValue(value=None, confidence=0.85 if ocr else ABSENT_CONF)
        cand, value = hit
        if value == "-":
            return self._field(None, cand, BASE[cand.how])
        return self._field(str(value), cand, BASE[cand.how])

    def payment_terms(self) -> FieldValue:
        def parse(c: Candidate) -> str | None:
            text = c.text.strip(" :")
            return text if any(p.search(text) for p in TERMS_PATTERNS) else None

        hit = first_valid(label_candidates(self.doc, "paymentTerms"), parse)
        if hit:
            cand, value = hit
            return self._field(str(value), cand, BASE[cand.how])
        for line in self.doc.lines:
            if line.y0 < self.body_top:
                continue
            for seg in line.segments():
                text = " ".join(w.text for w in seg)
                has_money = any(re.search(r"\d[.,]\d{2}$", w.text) for w in seg)
                if any(p.search(text) for p in TERMS_PATTERNS) and not has_money:
                    return self._field(text, Candidate(text, seg, line, "pattern"), BASE["pattern"])
        return self._missing("paymentTerms")

    def bank(self) -> tuple[FieldValue, FieldValue]:
        for line in self.doc.lines:
            text = line.text
            m = IBAN.search(text.upper())
            if m and iban_valid(m.group(1)):
                words = self._words_matching(line, m.group(1))
                value = m.group(1).replace(" ", "")
                cand = Candidate(value, words, line, "pattern")
                return self._field(True, cand, 0.97), self._field(value, cand, 0.95)
            routing = re.search(r"routing\s*(?:no\.?|number|#)?\s*:?\s*(\d{9})\b", text, re.I)
            account = re.search(r"account\s*(?:no\.?|number|#)?\s*:?\s*(\d[\d ]{4,20}\d)\b", text, re.I)
            if routing and account:
                value = f"{routing.group(1)}-{account.group(1).replace(' ', '')}"
                cand = Candidate(value, line.words, line, "pattern")
                return self._field(True, cand, 0.96), self._field(value, cand, 0.93)
            transit = re.search(r"transit\s*:?\s*(\d{5})", text, re.I)
            inst = re.search(r"institution\s*:?\s*(\d{3})", text, re.I)
            if transit and inst and account:
                value = f"{inst.group(1)}-{transit.group(1)}-{account.group(1).replace(' ', '')}"
                cand = Candidate(value, line.words, line, "pattern")
                return self._field(True, cand, 0.96), self._field(value, cand, 0.93)
        # Account and routing on separate lines ("Bank: …" / "Account … / Routing …" is one line,
        # but some layouts split them).
        joined = " ".join(line.text for line in self.doc.lines)
        if re.search(r"\b(iban|swift|bic|sort\s*code|routing|account\s*(?:no|number))\b", joined, re.I):
            return FieldValue(value=True, confidence=0.8), FieldValue(value=None, confidence=0.4)
        ocr = any(p.ocr for p in self.doc.pages)
        return (
            FieldValue(value=False, confidence=0.85 if ocr else ABSENT_CONF),
            FieldValue(value=None, confidence=0.85 if ocr else ABSENT_CONF),
        )

    @staticmethod
    def _words_matching(line: Line, text: str) -> list[Word]:
        parts = set(text.split())
        words = [w for w in line.words if w.text.upper() in parts]
        return words or line.words

    def line_items(self) -> list[LineItem]:
        header = self.header
        if header is None:
            self.warnings.append("line item table not found")
            return []
        has_pos = header.words[0].text.lower().startswith("pos")
        items: list[LineItem] = []
        lines = [ln for ln in self.doc.lines if ln.page == header.page and ln.y0 > header.y1]
        prev_bottom = header.y1
        for line in lines:
            if SUBTOTAL.search(line.text) or TOTAL_STRONG.search(line.text):
                break
            if line.y0 - prev_bottom > 6 * header.height:
                break
            words = line.words
            nums: list[Word] = []
            for w in reversed(words):
                if self._amount(w.text) is not None and not w.text.endswith("%") and len(nums) < 3:
                    nums.insert(0, w)
                else:
                    break
            desc_words = words[: len(words) - len(nums)]
            if has_pos and desc_words and desc_words[0].text.isdigit():
                desc_words = desc_words[1:]
            if len(nums) < 2 or not desc_words:
                if items:
                    break
                continue
            prev_bottom = line.y1
            values = [self._amount(w.text) for w in nums]
            if len(nums) == 3:
                qty, unit, amount = values
                qw, uw, aw = nums
            else:
                qty, amount = values
                unit = (amount / qty).quantize(Decimal("0.01")) if amount is not None and qty else None
                qw, aw = nums
                uw = None
            consistent = (
                qty is not None
                and unit is not None
                and amount is not None
                and abs(qty * unit - amount) < Decimal("0.011")
            )
            base = 0.97 if consistent else 0.6
            desc = " ".join(w.text for w in desc_words)

            def cell(value: str | None, ws: list[Word], b: float, line: Line = line) -> FieldValue:
                if value is None or not ws:
                    return FieldValue(value=value, confidence=0.5 if value else 0.0)
                return self._field(value, Candidate(value, ws, line, "same-run"), b)

            items.append(
                LineItem(
                    description=cell(desc, desc_words, 0.95),
                    qty=cell(qty_str(qty) if qty is not None else None, [qw], base),
                    unit_price=cell(money(unit) if unit is not None else None, [uw] if uw else [], base),
                    amount=cell(money(amount) if amount is not None else None, [aw], base),
                    bbox=bbox_of(line.words),
                )
            )
        return items
