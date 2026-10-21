"""Loads a PDF or image into pages of positioned words.

Text PDFs are read with pdfplumber. Pages without a usable text layer (scans saved as PDF) and
images go through OCR. Coordinates are normalised to the page (0–1, origin top-left), so the
same bounding boxes work at any zoom level in the UI.
"""

from __future__ import annotations

import io
import statistics
from dataclasses import dataclass, field

import pdfplumber
from PIL import Image

from . import ocr

PDF_MIME = "application/pdf"
IMAGE_MIMES = {"image/png", "image/jpeg", "image/jpg", "image/tiff", "image/webp"}
# A page with fewer extractable characters than this is treated as scanned.
MIN_TEXT_CHARS = 25
OCR_DPI = 300


class UnsupportedDocument(ValueError):
    pass


@dataclass
class Word:
    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    page: int
    conf: float = 1.0

    @property
    def height(self) -> float:
        return self.y1 - self.y0

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2


@dataclass
class Line:
    words: list[Word]
    page: int

    @property
    def text(self) -> str:
        return " ".join(w.text for w in self.words)

    @property
    def x0(self) -> float:
        return min(w.x0 for w in self.words)

    @property
    def x1(self) -> float:
        return max(w.x1 for w in self.words)

    @property
    def y0(self) -> float:
        return min(w.y0 for w in self.words)

    @property
    def y1(self) -> float:
        return max(w.y1 for w in self.words)

    @property
    def height(self) -> float:
        return statistics.median(w.height for w in self.words)

    @property
    def conf(self) -> float:
        return min(w.conf for w in self.words)

    def segments(self, gap_factor: float = 1.2) -> list[list[Word]]:
        """Splits the line where the horizontal gap is larger than ~1.2x the text height."""
        out: list[list[Word]] = []
        for w in self.words:
            if out and w.x0 - out[-1][-1].x1 <= gap_factor * max(self.height, 1e-6):
                out[-1].append(w)
            else:
                out.append([w])
        return out


@dataclass
class Page:
    index: int
    width: float
    height: float
    words: list[Word]
    ocr: bool = False
    rotation: float = 0.0
    lines: list[Line] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.lines = group_lines(self.words, self.index)


@dataclass
class Document:
    kind: str  # text | scanned | image
    pages: list[Page]

    @property
    def lines(self) -> list[Line]:
        return [line for p in self.pages for line in p.lines]

    @property
    def words(self) -> list[Word]:
        return [w for p in self.pages for w in p.words]

    @property
    def text_chars(self) -> int:
        return sum(len(w.text) for w in self.words)

    @property
    def ocr_mean_confidence(self) -> float | None:
        confs = [w.conf for p in self.pages if p.ocr for w in p.words]
        return round(statistics.fmean(confs), 3) if confs else None

    @property
    def text(self) -> str:
        return "\n".join(line.text for line in self.lines)


def group_lines(words: list[Word], page: int) -> list[Line]:
    """Clusters words into visual lines by their vertical centre, then sorts each by x."""
    lines: list[list[Word]] = []
    for w in sorted(words, key=lambda w: (w.cy, w.x0)):
        if lines:
            current = lines[-1]
            mean_cy = statistics.fmean(x.cy for x in current)
            ref_h = statistics.median(x.height for x in current)
            if abs(w.cy - mean_cy) <= 0.5 * max(ref_h, w.height * 0.6):
                current.append(w)
                continue
        lines.append([w])
    return [Line(sorted(ws, key=lambda w: w.x0), page) for ws in lines]


def detect_mime(data: bytes, declared: str | None = None) -> str:
    if data[:5] == b"%PDF-":
        return PDF_MIME
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if declared in IMAGE_MIMES or declared == PDF_MIME:
        return declared
    raise UnsupportedDocument("Only PDF, PNG, JPEG, TIFF and WebP files can be extracted")


def load(data: bytes, declared_mime: str | None = None) -> Document:
    mime = detect_mime(data, declared_mime)
    if mime == PDF_MIME:
        return _load_pdf(data)
    image = Image.open(io.BytesIO(data))
    image.load()
    page = _ocr_page(image, 0)
    return Document("image", [page])


def _load_pdf(data: bytes) -> Document:
    pages: list[Page] = []
    scanned = 0
    try:
        pdf = pdfplumber.open(io.BytesIO(data))
    except Exception as exc:  # pdfminer raises a zoo of exception types
        raise UnsupportedDocument(f"Could not open the PDF: {exc}") from exc
    with pdf:
        for i, p in enumerate(pdf.pages):
            raw = p.extract_words(keep_blank_chars=False, use_text_flow=False, x_tolerance=1.5)
            chars = sum(len(w["text"]) for w in raw)
            if chars >= MIN_TEXT_CHARS:
                w, h = float(p.width), float(p.height)
                words = [
                    Word(
                        str(r["text"]),
                        _clip(float(r["x0"]) / w),
                        _clip(float(r["top"]) / h),
                        _clip(float(r["x1"]) / w),
                        _clip(float(r["bottom"]) / h),
                        i,
                    )
                    for r in raw
                ]
                pages.append(Page(i, w, h, words))
            else:
                scanned += 1
                image = ocr.render_pdf_page(data, i, OCR_DPI)
                pages.append(_ocr_page(image, i))
    if not pages:
        raise UnsupportedDocument("The PDF has no pages")
    return Document("scanned" if scanned == len(pages) else "text", pages)


def _ocr_page(image: Image.Image, index: int) -> Page:
    result = ocr.ocr_image(image)
    words = [Word(t.text, t.x0, t.y0, t.x1, t.y1, index, t.conf) for t in result.words if t.text.strip()]
    return Page(index, result.width, result.height, words, ocr=True, rotation=result.rotation)


def _clip(v: float) -> float:
    return min(max(v, 0.0), 1.0)
