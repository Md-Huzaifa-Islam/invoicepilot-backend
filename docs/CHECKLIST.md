# InvoicePilot Backend — Checklist

Spec: `requirements/PROJECT_REQUIREMENTS.md`. This repo holds the API, extractor, n8n workflows,
seed and compose stack. Companion repo: `invoicepilot-frontend`.
Legend: `[ ]` pending · `[~]` in progress · `[x]` done & verified · `[!]` blocked.

### Phase 1 — Compose, n8n init import, skeletons, CI
- [x] Compose: postgres, n8n, n8n-init (import + publish), n8n-setup (owner + API key), extractor, api
- [x] API (Hono, health/ready, migrations at startup), Dockerfile
- [x] CI (python with Tesseract + API with Postgres + full stack, seed and e2e)

### Phase 2 — Seed invoice generator
- [x] 8 vendors × 3 layouts, 40 invoices with ground truth, deterministic
- [x] 5 scanned images (noise + rotation), 3 duplicates, 2 math errors, 1 bank change, 1 huge total
- [x] 30 history / 10 pending (`inbox-drop/pending`)

### Phase 3 — Extractor
- [x] Text vs scanned detection, Tesseract OCR with clean-up, deskew angle returned
- [x] Mock (heuristic) provider; every field has value, confidence, sourceText, bbox
- [x] OpenAI + Anthropic providers: structured output, repair retry, verification, fallback
- [x] `/extract`, `/render`, `/health`; accuracy ≥ 90% test; OCR path test

### Phase 4 — DB, internal API, rules, routing
- [x] Drizzle schema (spec §5 + export log, notifications, email log), auth (CLERK/ADMIN), seed users
- [x] Internal API (shared secret) for n8n: documents, invoices, events
- [x] Rules: math, dates, vendor fuzzy match, duplicates (hash / vendor+number / vendor+total+7 days), anomalies (3× avg, bank change, missing PO)
- [x] Routing: auto-approve vs NEEDS_REVIEW with reasons; approval chain

### Phase 5 — n8n workflows 01, 02, 99 + e2e
- [x] 01 upload, 02 mailbox folder watcher, 02b IMAP (inactive), 10 shared processing sub-flow, 99 error handler
- [x] e2e: workflow JSON schema check + upload webhook → NEEDS_REVIEW (+ duplicate, e-mail, export paths)
- [x] `make seed`: 30 invoices replayed through the real pipeline, 10 left in pending
### Phase 6 — Review API (edits → corrections, live re-validation, approve/reject/duplicate)
- [x] API done and tested (UI in the frontend repo)
### Phase 7 — Export workflow 03 (CSV default, Sheets optional), retries + notification
- [x] API side: ExportProvider (CSV, Google Sheets, Xero stub), idempotent run, attempt log, failure → FAILED + notification, retry
- [x] Workflow 03 (retries ×3, FAILED + notification; verified with a simulated outage)
### Phase 8 — Notifications 04, dashboard, workflows API, vendors, settings
### Phase 9 — Email simulator, docs, final verification
- [x] Email simulator API + mailbox claim/finish
- [x] README (n8n screenshots, mermaid, human-in-the-loop & fraud checks, accuracy table), architecture, accuracy report, portfolio.md
- [x] Clean-room run from fresh clones; CI green
