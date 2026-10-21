"""OCR with Tesseract, plus the image clean-up that makes phone/scanner images readable.

Steps: greyscale → upscale small images to ~300 dpi → straighten (projection-profile deskew) →
invert dark bands (white-on-colour headers) → light denoise → Tesseract word boxes.
The deskew angle is returned so the page viewer can show the same straightened image the
bounding boxes refer to.
"""

from __future__ import annotations

import io
from dataclasses import dataclass

import numpy as np
import pypdfium2 as pdfium
import pytesseract
from PIL import Image, ImageFilter, ImageOps

TARGET_WIDTH = 2500  # ≈ 300 dpi for Letter/A4
TESSERACT_CONFIG = "--oem 1 --psm 3"
# Words below this Tesseract confidence are almost always noise read as text.
MIN_WORD_CONF = 20


@dataclass
class OcrWord:
    text: str
    x0: float
    y0: float
    x1: float
    y1: float
    conf: float


@dataclass
class OcrResult:
    words: list[OcrWord]
    width: float
    height: float
    rotation: float


def render_pdf_page(data: bytes, index: int, dpi: int) -> Image.Image:
    doc = pdfium.PdfDocument(data)
    try:
        image: Image.Image = doc[index].render(scale=dpi / 72).to_pil()
        return image
    finally:
        doc.close()


def prepare(image: Image.Image, rotation: float | None = None) -> tuple[Image.Image, float]:
    """Greyscale, upscale and straighten. Returns the image and the rotation applied."""
    gray = ImageOps.exif_transpose(image).convert("L")
    if rotation is None:
        # Denoise at native resolution: speckles are still 1–2 px here and vanish.
        gray = gray.filter(ImageFilter.MedianFilter(3))
    if gray.width < TARGET_WIDTH * 0.8:
        scale = TARGET_WIDTH / gray.width
        gray = gray.resize((TARGET_WIDTH, round(gray.height * scale)), Image.Resampling.LANCZOS)
    angle = estimate_skew(gray) if rotation is None else rotation
    if abs(angle) >= 0.05:
        gray = gray.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=255)
    return gray, angle


def estimate_skew(gray: Image.Image, limit: float = 5.0) -> float:
    """The rotation (degrees) that makes text rows sharpest: maximises the row-profile variance."""
    small = gray.copy()
    small.thumbnail((900, 1200))
    arr = np.asarray(small, dtype=np.float32)
    ink = Image.fromarray(((arr < _otsu(arr)) * 255).astype(np.uint8))

    def score(angle: float) -> float:
        rotated = np.asarray(ink.rotate(angle, resample=Image.Resampling.NEAREST, fillcolor=0))
        profile = rotated.sum(axis=1, dtype=np.float64)
        return float(np.square(np.diff(profile)).sum())

    best = max(np.arange(-limit, limit + 0.01, 0.5), key=score)
    fine = np.arange(best - 0.5, best + 0.51, 0.05)
    return round(float(max(fine, key=score)), 2)


def _background(gray: Image.Image) -> Image.Image:
    """Local median on a downscaled copy (≈90 px window): the paper/band colour, not the text."""
    small = gray.resize((max(gray.width // 8, 1), max(gray.height // 8, 1)), Image.Resampling.BOX)
    return small.filter(ImageFilter.MedianFilter(11)).resize(gray.size, Image.Resampling.BILINEAR)


def invert_dark_regions(gray: Image.Image) -> Image.Image:
    """White text on a dark band OCRs badly; flip such regions to dark-on-light, then flatten
    the background to white so Tesseract treats the band as ordinary text, not a picture."""
    arr = np.asarray(gray, dtype=np.float32)
    mask = np.asarray(_background(gray), dtype=np.float32) < 120
    if mask.any():
        arr = np.where(mask, 255 - arr, arr)
    flipped = Image.fromarray(arr.astype(np.uint8))
    bg = np.maximum(np.asarray(_background(flipped), dtype=np.float32), 1)
    flat = np.clip(arr / bg * 255, 0, 255)
    return Image.fromarray(flat.astype(np.uint8))


def ocr_image(image: Image.Image) -> OcrResult:
    gray, angle = prepare(image)
    clean = invert_dark_regions(gray)
    data = pytesseract.image_to_data(clean, config=TESSERACT_CONFIG, output_type=pytesseract.Output.DICT)
    w, h = clean.size
    words: list[OcrWord] = []
    for i, text in enumerate(data["text"]):
        conf = float(data["conf"][i])
        if not text.strip() or conf < MIN_WORD_CONF:
            continue
        left, top, width, height = (int(data[k][i]) for k in ("left", "top", "width", "height"))
        words.append(
            OcrWord(
                text=text.strip(),
                x0=left / w,
                y0=top / h,
                x1=(left + width) / w,
                y1=(top + height) / h,
                conf=round(conf / 100, 3),
            )
        )
    return OcrResult(words, float(w), float(h), angle)


def render_page_png(data: bytes, mime: str, page: int, rotation: float, width: int) -> bytes:
    """The page as the viewer shows it: straightened by the extraction's rotation."""
    if mime == "application/pdf":
        doc = pdfium.PdfDocument(data)
        try:
            if page >= len(doc):
                raise IndexError(page)
            p = doc[page]
            image = p.render(scale=width / p.get_width()).to_pil()
        finally:
            doc.close()
    else:
        image = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
    if abs(rotation) >= 0.05:
        image = image.convert("RGB").rotate(
            rotation, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=(255, 255, 255)
        )
    if image.width != width:
        image = image.resize((width, round(image.height * width / image.width)), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    image.convert("RGB").save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def _otsu(arr: np.ndarray) -> float:
    hist, edges = np.histogram(arr, bins=256, range=(0, 256))
    total = arr.size
    sum_all = float(np.dot(hist, edges[:-1]))
    w_b = 0.0
    sum_b = 0.0
    best, threshold = -1.0, 128.0
    for t in range(256):
        w_b += hist[t]
        if w_b == 0:
            continue
        w_f = total - w_b
        if w_f == 0:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (sum_all - sum_b) / w_f
        between = w_b * w_f * (m_b - m_f) ** 2
        if between > best:
            best, threshold = between, float(t)
    return threshold
