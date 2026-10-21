# Progress

Phases follow spec §12. Each entry: what was done, how it was verified, what's next.

## Phases 2–3 — Seed generator and extractor (2026-10-21)

- Done: deterministic invoice generator (8 vendors, 3 layouts, 40 invoices incl. 5 scans, 3 duplicates, 2 math errors, bank change, huge total, missing PO, new vendor) with ground truth; FastAPI extractor with text/OCR detection, OCR clean-up, heuristic (mock) provider, OpenAI and Anthropic providers with repair retry and fallback, `/extract`, `/render`, `/health`; accuracy evaluator.
- Verified: seed 7 tests; extractor ruff + mypy strict + 42 tests in the Docker dev image (Tesseract). Mock accuracy on the seed set: 100% header fields (35 PDFs and 5 scans), 99.2% line items; held-out seeds 42 / 1234: 99.8% / 100% header fields.
- Found & fixed while measuring: speckle noise produced garbage words (median denoise at native resolution); white-on-colour letterheads were skipped by Tesseract (band inversion + background flattening); OCR reads "·" as "-" (separator); the made-up fraud IBAN failed its checksum.
- Next: API skeleton, compose with n8n + init import, CI.

## Phase 4 — API: schema, internal API, rules, routing, review, exports (2026-10-21)

- Done: Drizzle schema (spec §5 + export attempts, notifications, e-mail log) and migration; JWT auth with CLERK/ADMIN; internal API for n8n (documents with sha256 dedupe, extraction results, events, export run/report, notifications, e-mail log); rules engine + routing + approval chain; review API (edits → corrections, live re-validation, approve with override reason, reject, duplicate, retry export); export providers (CSV, Google Sheets, Xero stub); notification channels (dev, Slack, SMTP); dashboard; vendors; settings; n8n workflows/executions proxy; upload → n8n webhook; email simulator; page rendering cache; compose file.
- Verified: typecheck, lint, 63 tests (26 rule/routing unit tests incl. tolerance edges; intake, routing, review, approval chain, export idempotency and failure path, notifications, dashboard accuracy, vendors, upload, email simulator, documents, Sheets request shape).
- Found & fixed: "anomalies caught" disappeared once a reviewer fixed the field (now counted from the first validation).
- Next: n8n workflows 01/02/10/99 + init/setup scripts, full Docker boot, e2e test.
