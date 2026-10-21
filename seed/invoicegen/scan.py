"""Turns a PDF into a "scanned" image: rasterised, grey, slightly rotated, noisy and soft."""

from __future__ import annotations

import io
import random

import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageFilter


def scan(pdf: bytes, rng: random.Random, fmt: str = "PNG") -> bytes:
    doc = pdfium.PdfDocument(pdf)
    try:
        page = doc[0]
        image = page.render(scale=200 / 72, grayscale=True).to_pil().convert("L")
    finally:
        doc.close()

    angle = rng.choice((-1, 1)) * rng.uniform(0.8, 2.5)
    image = image.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=255)
    image = image.filter(ImageFilter.GaussianBlur(radius=0.6))

    arr = np.asarray(image, dtype=np.float32)
    noise_rng = np.random.default_rng(rng.randint(0, 2**31))
    arr = arr * 0.92 + 14  # slightly grey paper, slightly faded ink
    arr += noise_rng.normal(0, 9, arr.shape)
    speckles = noise_rng.random(arr.shape) < 0.0015
    arr[speckles] = noise_rng.uniform(0, 120, int(speckles.sum()))
    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="L")

    buf = io.BytesIO()
    if fmt == "JPEG":
        out.save(buf, format="JPEG", quality=72)
    else:
        out.save(buf, format="PNG", optimize=True)
    return buf.getvalue()
