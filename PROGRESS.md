# Progress

Phases follow spec §12. Each entry: what was done, how it was verified, what's next.

## Phases 2–3 — Seed generator and extractor (2026-10-21)

- Done: deterministic invoice generator (8 vendors, 3 layouts, 40 invoices incl. 5 scans, 3 duplicates, 2 math errors, bank change, huge total, missing PO, new vendor) with ground truth; FastAPI extractor with text/OCR detection, OCR clean-up, heuristic (mock) provider, OpenAI and Anthropic providers with repair retry and fallback, `/extract`, `/render`, `/health`; accuracy evaluator.
- Verified: seed 7 tests; extractor ruff + mypy strict + 42 tests in the Docker dev image (Tesseract). Mock accuracy on the seed set: 100% header fields (35 PDFs and 5 scans), 99.2% line items; held-out seeds 42 / 1234: 99.8% / 100% header fields.
- Found & fixed while measuring: speckle noise produced garbage words (median denoise at native resolution); white-on-colour letterheads were skipped by Tesseract (band inversion + background flattening); OCR reads "·" as "-" (separator); the made-up fraud IBAN failed its checksum.
- Next: API skeleton, compose with n8n + init import, CI.
