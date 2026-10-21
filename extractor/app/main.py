"""InvoicePilot extraction service.

POST /extract  multipart `file` (+ optional `provider=mock`) → ExtractionResult JSON
POST /render   multipart `file`, `page`, `rotation`, `width` → the page as PNG (straightened
               exactly like the extraction, so bounding boxes line up)
GET  /health   liveness + configured provider + Tesseract version
"""

from __future__ import annotations

import logging
from typing import Annotated, Any

import pytesseract
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response

from .documents import UnsupportedDocument, detect_mime
from .ocr import render_page_png
from .pipeline import extract
from .providers.registry import provider_for
from .settings import settings

logging.basicConfig(level=settings().log_level, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("extractor")

app = FastAPI(title="InvoicePilot extractor", version="0.1.0")


async def _read(file: UploadFile) -> bytes:
    limit = settings().max_upload_mb * 1024 * 1024
    data = await file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, f"File larger than {settings().max_upload_mb} MB")
    if not data:
        raise HTTPException(400, "Empty file")
    return data


@app.get("/health")
def health() -> dict[str, Any]:
    try:
        tesseract = str(pytesseract.get_tesseract_version())
    except pytesseract.TesseractNotFoundError:
        tesseract = None
    return {"status": "ok", "provider": settings().extraction_provider, "tesseract": tesseract}


@app.post("/extract")
async def extract_endpoint(
    file: Annotated[UploadFile, File()],
    provider: Annotated[str | None, Form()] = None,
) -> JSONResponse:
    data = await _read(file)
    try:
        mime = detect_mime(data, file.content_type)
        result = extract(data, mime, provider_for(settings(), data, mime, provider))
    except UnsupportedDocument as exc:
        raise HTTPException(415, str(exc)) from exc
    log.info(
        "extracted %s (%s, %d pages) in %d ms by %s",
        file.filename,
        result.document.kind,
        len(result.document.pages),
        result.extraction_ms,
        result.extracted_by,
    )
    return JSONResponse(result.model_dump(by_alias=True, mode="json"))


@app.post("/render")
async def render_endpoint(
    file: Annotated[UploadFile, File()],
    page: Annotated[int, Form(ge=0)] = 0,
    rotation: Annotated[float, Form(ge=-10, le=10)] = 0.0,
    width: Annotated[int, Form(ge=200, le=2400)] = 1200,
) -> Response:
    data = await _read(file)
    try:
        mime = detect_mime(data, file.content_type)
        png = render_page_png(data, mime, page, rotation, width)
    except UnsupportedDocument as exc:
        raise HTTPException(415, str(exc)) from exc
    except IndexError as exc:
        raise HTTPException(404, f"Page {page} does not exist") from exc
    return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=86400"})
