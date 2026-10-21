# InvoicePilot: AI Invoice-to-Accounting Automation
> Build spec and PRD. Place this file in an empty repo as `SPEC.md`.

---

## 0. Prompts

### Master Prompt (paste into Claude Code)
```
You are a senior automation and full-stack engineer. Read SPEC.md in this repository completely before writing any code.

Build the entire InvoicePilot project exactly as specified, following the phases in section 12 (Build Plan) in order.

Rules:
- Do not ask me questions. When something is ambiguous, choose the simplest production-sensible option and record it in DECISIONS.md.
- After each phase: install, lint, typecheck, tests. Fix every failure before moving on. Append to PROGRESS.md.
- The extraction LLM, OCR, email intake and accounting export sit behind provider interfaces with mock implementations used by default. The demo must work with `docker compose up` (including the n8n container) and zero API keys.
- n8n is the orchestrator. Ship the workflows as importable JSON files in /n8n/workflows, and import them automatically on startup via the n8n CLI in an init container.
- Every extracted field carries a confidence value. Low-confidence documents must go to human review, never straight to export.
- Never commit secrets. Provide a documented .env.example.
- Finish with every item in section 13 and the README in section 14.

Start now with Phase 1.
```

### Resume Prompt
```
Read SPEC.md, PROGRESS.md and DECISIONS.md. Continue from the next unfinished phase in section 12 with the same rules.
```

---

## 1. Product Overview
**One-liner:** Vendor invoices arrive by email or upload. InvoicePilot extracts every field with AI, validates the numbers, flags duplicates and anomalies, routes uncertain ones to a human review screen, and pushes approved invoices to Google Sheets or accounting, all orchestrated by n8n.

**Portfolio story:** "Finance teams still type invoices by hand. I built a human-in-the-loop pipeline that automates the boring 90% and safely flags the risky 10%."

## 2. Tech Stack (fixed)
- **Orchestration:** **n8n** (self-hosted Docker). Workflows versioned as JSON.
- **Extraction service:** Python 3.12 **FastAPI**:
  - pdfplumber for text PDFs.
  - Tesseract OCR via pytesseract for scanned PDFs and images.
  - `ExtractionProvider`: OpenAI or Anthropic vision/structured output, or Mock (regex + layout heuristics tuned on the seed invoices).
- **App (review UI + API):** Next.js 15 + TypeScript + Tailwind + shadcn/ui, Route Handlers, Drizzle ORM
- **DB:** PostgreSQL (shared; n8n uses its own schema)
- **Storage:** local volume in dev, S3-compatible interface
- **Exports:** `ExportProvider` with `GoogleSheetsProvider`, `CsvExportProvider` (default), and a stub `XeroProvider` interface documented for extension
- **Email intake:** n8n IMAP trigger in real mode. The mock is a watched folder `/inbox-drop` plus an "Email simulator" page.
- **Infra:** Docker Compose (postgres, n8n, n8n-init, extractor, web), CI

## 3. Users
- **AP clerk:** reviews flagged invoices, corrects fields, approves or rejects.
- **Finance admin:** settings (vendors, thresholds, approval rules), dashboard, exports.

## 4. Features

### 4.1 Intake
- Upload (drag-drop, multiple) in the web app, which calls the n8n webhook.
- Email: an n8n workflow polls the inbox, saves PDF/JPG/PNG attachments, ignores others, and logs the sender.
- Every document gets a `Document` record with a sha256 hash. An exact duplicate file is rejected with a link to the original.

### 4.2 Extraction (FastAPI `/extract`)
- Detect text vs scanned. Run OCR when needed.
- **Output schema (Pydantic, strict):**
  - `vendorName`, `vendorTaxId`, `invoiceNumber`, `invoiceDate`, `dueDate`, `currency`, `subtotal`, `tax`, `total`, `poNumber`.
  - `lineItems[{description, qty, unitPrice, amount}]`, `paymentTerms`, `bankDetailsPresent bool`.
- Every field returns `{value, confidence 0-1, sourceText?, bbox?}`. Bounding boxes come from pdfplumber words or OCR boxes, so the UI can highlight them.
- LLM path: JSON-schema structured output plus a repair retry. Mock path: deterministic regex/heuristics.

### 4.3 Validation & Risk Rules
- **Math checks:** sum(lineItems) ≈ subtotal (±0.01), subtotal + tax ≈ total.
- **Dates:** dueDate ≥ invoiceDate; invoiceDate not in the future.
- **Vendor matching:** fuzzy match against the vendor master (rapidfuzz). A new vendor gets flagged.
- **Duplicates:** same vendor + invoiceNumber, or same vendor + total + date within 7 days, is a possible duplicate.
- **Anomalies:**
  - Total more than 3× the vendor's historical average.
  - Bank details changed vs the stored vendor record (a fraud signal).
  - Missing PO when the vendor requires one.
- **Routing:** if every field's confidence ≥ threshold (default 0.85) and there are no rule failures, auto-approve (configurable). Otherwise send to the `NEEDS_REVIEW` queue with reasons.

### 4.4 Human Review UI (core)
- Split screen: document viewer (PDF/image with zoom) on the left, the extracted form on the right.
- Low-confidence fields highlighted amber, failing rules red, with reasons listed at the top.
- Clicking a field highlights its bounding box on the document.
- Edit fields and line items. Totals recompute live and the rules re-run live.
- Approve, Reject (reason), or "Mark as duplicate". Keyboard shortcuts (A/R/J/K).
- Every edit is stored as a `Correction` (field, before, after), which feeds the accuracy stats.

### 4.5 Export
- **Approved:** an n8n export workflow appends a row to Google Sheets (or writes a CSV in `/exports`), then marks the invoice EXPORTED with the external reference.
- Retries with error notification. The export log is visible.
- Optional approval chain: invoices above $X need a finance-admin approval after the clerk.

### 4.6 Notifications
An n8n workflow sends a Slack or email notification (mock: dev inbox page) for:
- Anomaly detected.
- Invoice due within 3 days and not yet exported.
- Daily digest.

### 4.7 Dashboard
Invoices processed (by status), auto-approval rate, average processing time, field-level extraction accuracy (from corrections), top vendors by spend, upcoming due amounts, anomalies caught.

### 4.8 Workflow Transparency
- `/workflows` page: lists the n8n workflows with descriptions, a link to open the n8n editor, and the last 20 executions (via the n8n API) with status.
- Each invoice shows its pipeline timeline: received → extracted → validated → reviewed → exported.

## 5. Data Model (Drizzle)
```
User(id, email, passwordHash, role[CLERK,ADMIN])
Vendor(id, name, aliases text[], taxId, bankFingerprint, requiresPo bool, avgTotal numeric, createdAt)
Document(id, filename, mime, sha256 unique, storagePath, source[UPLOAD,EMAIL], senderEmail, pages, createdAt)
Invoice(id, documentId, vendorId nullable, status[RECEIVED,EXTRACTED,NEEDS_REVIEW,APPROVED,PENDING_ADMIN,REJECTED,EXPORTED,FAILED],
        fields jsonb, lineItems jsonb, total numeric, currency, invoiceNumber, invoiceDate, dueDate,
        overallConfidence float, ruleResults jsonb, reviewReasons text[], extractedBy, extractionMs, exportedRef, createdAt, updatedAt)
  index(vendorId, invoiceNumber)
Correction(id, invoiceId, field, before, after, userId, createdAt)
ReviewAction(id, invoiceId, userId, action, reason, createdAt)
PipelineEvent(id, invoiceId, stage, status, detail jsonb, createdAt)
Setting(key PK, value jsonb)   -- thresholds, autoApprove, approvalLimit, exportTarget
```

## 6. APIs
- **Extractor (FastAPI):** `POST /extract` (file), `GET /health`
- **App:**
  - `POST /api/upload`.
  - `POST /api/internal/invoices` (called by n8n with a shared-secret header).
  - `POST /api/internal/invoices/:id/events`.
  - `GET /api/invoices?status=&vendor=`, `GET /api/invoices/:id`, `PATCH /api/invoices/:id`, `POST /api/invoices/:id/approve|reject|duplicate`.
  - CRUD `/api/vendors`, `GET/PUT /api/settings`, `GET /api/dashboard`, `GET /api/workflows/executions`.

## 7. n8n Workflows (ship as JSON in `/n8n/workflows`)
1. `01-intake-upload`: Webhook → save file → create Document via app API → call extractor → POST results to app (validation runs in the app) → branch on status.
2. `02-intake-email`: IMAP trigger (or folder watcher in mock) → split attachments → same sub-flow as 01 (use Execute Workflow).
3. `03-export-approved`: triggered by app webhook on approval → Google Sheets append / CSV → report back → error branch with retries and notification.
4. `04-notifications`: anomaly webhook + daily cron digest + due-soon cron.

Each workflow has an error workflow attached (`99-error-handler`) that logs to the app and notifies.

## 8. Pages
`/login`, `/inbox` (queue with tabs per status), `/invoices/[id]` (review split screen), `/upload`, `/email-simulator`, `/vendors`, `/dashboard`, `/workflows`, `/settings`, `/dev/inbox`

## 9. Seed / Demo Data
`make seed`:
- **Generate 40 realistic invoices** with reportlab/WeasyPrint across 8 fictional vendors and 3 layouts. Include 5 deliberately scanned-looking images (noise + rotation), 3 duplicates, 2 math errors, 1 changed bank details, 1 huge-total anomaly.
- Users: `clerk@invoicepilot.dev`, `admin@invoicepilot.dev` / `Demo1234!`.
- Process 30 of them at seed time so the dashboard has history. Leave 10 in `/inbox-drop/pending` for the live demo.

## 10. Testing Requirements
- Extractor (pytest): field accuracy on the seed set in mock mode at least 90%. OCR path works on the scanned samples.
- Validation rules: unit tests for each rule, including tolerance edges.
- Duplicate detection (exact hash, plus the vendor+number and fuzzy cases).
- Routing: high-confidence clean invoice auto-approves; any red rule never auto-approves.
- n8n: the workflow JSON validates (schema check) and an e2e test triggers the upload webhook and asserts the invoice reaches EXTRACTED/NEEDS_REVIEW.
- Playwright: upload → review → fix field → approve → appears in CSV/Sheet export.

## 11. Repo Structure
```
extractor/ (FastAPI, tests)   web/ (Next.js + Drizzle)   n8n/workflows/*.json  n8n/init.sh
seed/ (invoice generator)  inbox-drop/  exports/  docs/architecture.md
docker-compose.yml  Makefile  .env.example  .github/workflows/ci.yml
```

## 12. Build Plan
1. Compose with n8n + init import, Postgres, extractor and web skeletons, CI.
2. Seed invoice generator (PDFs + scanned images).
3. Extractor: text/OCR detection, mock extractor, LLM provider, confidence + bbox, plus accuracy tests.
4. Web DB schema, internal API, validation rules engine, routing, plus tests.
5. n8n workflows 01 + 02 + 99, with the e2e test.
6. Review UI split screen with bbox highlighting and live re-validation.
7. Export workflow 03 (CSV default, Google Sheets optional), approval chain.
8. Notifications workflow 04, dashboard, workflows page, vendors, settings.
9. Email simulator page, Playwright, polish, README.

## 13. Acceptance Checklist
- [ ] `docker compose up` imports the n8n workflows automatically, with zero API keys
- [ ] Mock extraction at least 90% field accuracy on the seed set
- [ ] Duplicates, math errors, bank-change and anomaly cases are all caught and routed to review
- [ ] Clicking a field highlights it on the document
- [ ] Approved invoices are exported, and a failed export retries and notifies
- [ ] The dashboard shows auto-approval rate and accuracy from corrections
- [ ] CI green. README complete with n8n screenshots.

## 14. Portfolio Deliverables
**README:** n8n canvas screenshots, a mermaid flow, a "Human-in-the-loop & fraud checks" section, and an accuracy table.

**Upwork title:** `InvoicePilot: AI Invoice Processing Automation | n8n, FastAPI, OCR, OpenAI, Google Sheets`

**Case study:**
> **Problem:** Accounts-payable teams type invoices into spreadsheets by hand. It's slow, and duplicates or fraudulent bank-detail changes slip through.
> **Approach:** n8n orchestrates intake from email and upload, a FastAPI service extracts fields with OCR + AI and per-field confidence, and business rules catch math errors, duplicates and anomalies. Uncertain invoices go to a review screen before export.
> **Result:** __% of invoices auto-processed, __% field accuracy, and 100% of seeded duplicates and fraud signals caught before export.

**Loom script (70 s):** drop 5 invoices → n8n executions run → inbox shows auto-approved and flagged → open a flagged one (bank details changed) → click a field to highlight it → fix and approve → row appears in Google Sheet/CSV → dashboard.
