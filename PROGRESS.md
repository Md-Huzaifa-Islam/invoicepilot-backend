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

## Phases 1 and 5 — Compose, n8n workflows, seed, e2e (2026-10-21)

- Done: compose (Postgres 17, extractor, n8n 2.44 + n8n-init import/publish + n8n-setup owner/API key, API) on `invoicepilot-net`; workflows 01, 02, 02b, 03, 04, 10, 99 with the shared-secret credential; app ↔ n8n contract (n8n branches; e-mail claim/register/finish; internal file download); `make seed` replaying 30 invoices through the real pipeline; Makefile; CI (python with Tesseract, API with Postgres, full stack + seed + e2e).
- Verified: fresh `docker compose down -v && make up` → healthy, workflows active, owner + key created; `make seed` 19 s → 27 exported, ML-3 rejected (math), QD-4 duplicate, NW-5 byte-identical copy rejected at intake, VC-1 new vendor added on approval, QD-2 approved by the admin (above the limit); `pnpm test:e2e` 7/7 against the live stack (workflow JSON schema; webhook auth; upload → NEEDS_REVIEW with the bank-change flag + anomaly notification; duplicate file; e-mail with an ignored attachment; export with a simulated outage → 3 attempts → FAILED + notification → retry → EXPORTED in the CSV); API 64 tests.
- Found & fixed: `docker compose up` re-ran n8n-init and briefly deactivated workflows under a running n8n (now hash-guarded, `make n8n-reload` for edits); `--wait` failed on the finished setup container (API now depends on it); the folder watcher fired once for `incoming/` itself; generator output was root-owned (runs as the host user).
- Next: README, architecture doc, accuracy report, portfolio doc; then the frontend repo.

## Docs and measurements (2026-10-21)

- Done: README (results, mermaid flow, workflow table, n8n canvas screenshots, human-in-the-loop & fraud checks, accuracy), `docs/architecture.md`, `docs/accuracy.md` (`make eval`: seed set + two held-out sets), `docs/portfolio.md`.
- Measured on a fresh seed + the 10 demo invoices e-mailed in: 28 of 39 straight-through (72%), arrival → exported 0.9 s average on that path, every seeded duplicate / math / fraud case flagged before export, the low-confidence scan held.
- Found & fixed: n8n-setup hit n8n's REST API before it was mounted (404 in CI; now waits for /rest/settings); `seed/output` was created root-owned by compose in CI (make up creates it first); workflow 10's canvas had overlapping nodes.

## Final verification (2026-10-21)

- Clean-room run from fresh GitHub clones of both repos (no `.env`, fresh volumes): `make up` healthy in 2 min 17 s (workflows imported and published, owner + API key created), `make seed` 19 s (27 exported, 2 rejected, 10 pending), `/api/ready` all up; n8n e2e 7/7; API 66, extractor 42 (OCR in Docker), seed 7 tests; frontend 11 unit tests and Playwright 3/3 against the clone's stack. CI green on both repos (frontend e2e job skipped while the repos are private).
