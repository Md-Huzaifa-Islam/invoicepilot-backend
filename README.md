# InvoicePilot — backend

**AI invoice-to-accounting automation, orchestrated by n8n.** Vendor invoices arrive by e-mail or upload. A FastAPI service extracts every field with OCR + AI and a confidence per field, the app validates the numbers and checks for duplicates and fraud signals, uncertain invoices wait for a person in the review UI, and approved ones are exported to Google Sheets or CSV.

> Finance teams still type invoices by hand. This pipeline automates the boring majority and safely flags the risky rest.

This repo: the n8n workflows, the extraction service, the API (rules, routing, review, exports, notifications), the seed generator and the Docker stack. The web app is [`invoicepilot-frontend`](https://github.com/Md-Huzaifa-Islam/invoicepilot-frontend).

![n8n: the shared processing sub-flow](docs/screenshots/n8n-10-process-document.png)

## Results (measured on the seeded demo)

| | |
|---|---|
| Straight-through processing | **72%** of invoices (28 of 39) auto-approved and exported with no human touch; arrival → exported in **0.9 s** on average |
| Extraction accuracy (no API keys) | **100%** of header fields on the 40 demo invoices, **99.8–100%** on two held-out sets; line items 97.6–99.2% ([details](docs/accuracy.md)) |
| Fraud and error checks | **100%** of the seeded cases caught before export: 3/3 duplicates (identical file, re-sent number, re-issued with the same total), 2/2 math errors, the changed bank account, the 11× total, the missing PO |
| Extraction time | 15 ms per text PDF, ~2.1 s per scanned image (OCR) |

## Run it (no API keys needed)

```bash
make up      # postgres, extractor, n8n (+ workflow import, owner + API key), api
make seed    # 40 invoices generated; 30 replayed through n8n, 10 left for the live demo
```

Then start the web app from the frontend repo (`docker compose up -d --build --wait`) and open http://localhost:3060 (`clerk@invoicepilot.dev` or `admin@invoicepilot.dev`, password `Demo1234!`). The n8n editor is at http://localhost:5678 (`admin@invoicepilot.dev` / `Demo1234!`).

Live demo: in the web app's **Email simulator**, attach the 10 demo invoices and send. n8n picks the e-mail up, extracts each attachment, and within seconds the inbox shows what went straight to export and what is held, with the reason.

| Port | Service |
|---|---|
| 5450 | Postgres |
| 8060 | Extractor (`/docs` for OpenAPI) |
| 5678 | n8n |
| 4060 | API |

## How it works

```mermaid
flowchart LR
  A[Upload] --> W01[01 Intake: upload]
  B[E-mail: mailbox folder or IMAP] --> W02[02 Intake: e-mail]
  W01 --> W10[10 Process document]
  W02 --> W10
  W10 -->|/extract| X[Extractor: text or OCR → fields, confidence, boxes]
  W10 -->|results| R[App: rules + routing]
  R -->|anomaly| W04[04 Notifications]
  R -->|auto-approved| W03[03 Export]
  R -->|uncertain or flagged| H[Human review]
  H -->|approve| W03
  W03 -->|CSV / Google Sheets, 3 attempts| OUT[(Accounting)]
  W03 -->|failed| W04
```

**n8n is the orchestrator.** The workflows ship as JSON in [`n8n/workflows`](n8n/workflows) and are imported and published automatically on start-up by the `n8n-init` container (n8n CLI); `n8n-setup` creates the owner account and an API key so the app can show executions. Every workflow has the error workflow (99) attached.

| Workflow | |
|---|---|
| **01 Intake: upload** | Webhook (shared-secret header auth) → store the file through the app (sha256: an identical file is rejected with a link to the original) → answer the app → run 10 |
| **02 Intake: e-mail** | Folder watcher on the mock mailbox; claims each message atomically, logs the sender, stores PDF/PNG/JPG attachments, ignores the rest, runs 10 for each |
| **02b Intake: e-mail (IMAP)** | Same steps for a real inbox (inactive until IMAP credentials are added) |
| **10 Process document** | Download → extractor → app validates and routes → branch: anomalies → 04, approved → 03, otherwise wait for a person |
| **03 Export** | Approved invoice → export row (3 attempts) → mark EXPORTED with the reference, or FAILED + notification |
| **04 Notifications** | Anomaly alerts, invoices due within 3 days (hourly), daily digest (08:00) |
| **99 Error handler** | Logs the failure on the invoice timeline and notifies |

| | |
|---|---|
| ![01](docs/screenshots/n8n-01-intake-upload.png) | ![02](docs/screenshots/n8n-02-intake-email.png) |
| ![03](docs/screenshots/n8n-03-export.png) | ![04](docs/screenshots/n8n-04-notifications.png) |

## Human-in-the-loop & fraud checks

Nothing is exported unless every field is confident **and** every check passes. Everything else waits for a person, with the reason:

- **Per-field confidence.** Each value comes with a confidence (how it was found × OCR word confidence; amounts are boosted when the arithmetic agrees). Below 0.85 → review, highlighted amber on the review screen, with the box drawn on the document.
- **Math.** Line items must add up to the subtotal and subtotal + tax to the total (±0.01).
- **Dates.** Due date not before the invoice date; invoice date not in the future.
- **Vendor matching.** Fuzzy match on name and aliases (token-set ratio) or exact tax ID; a vendor not in the master is flagged and can be added on approval.
- **Duplicates.** Identical file (sha256, rejected at intake), same vendor + invoice number, same vendor + total within 7 days.
- **Fraud signals.** Bank account different from the vendor record (the classic invoice-redirection scam; accounts are stored only as fingerprints and are never overwritten by an approval), total above 3× the vendor's average, missing PO for vendors that require one.
- **Approval chain.** Totals above the limit need a finance admin after the clerk. Approving while checks fail requires a written reason.
- **Audit trail.** Every edit is a correction (field, before, after, who) — which also feeds the dashboard's field accuracy — and every step is on the invoice's timeline.

## Accuracy

The default extractor needs no API keys: deterministic labels + layout heuristics tuned on the seed invoices, with Tesseract for scans. Measured by `make eval` against the generator's ground truth:

| Set | Documents | Header fields | Line items |
|---|---|---|---|
| Seed set (the demo invoices) | 35 PDFs + 5 scans | 100.0% | 99.2% |
| Held-out A (other items, amounts, dates, scan noise) | 35 + 5 | 99.8% | 97.6% |
| Held-out B | 35 + 5 | 100.0% | 98.4% |

Scans are rotated 0.8–2.5° with noise and blur; the OCR path straightens them, inverts coloured letterheads and still reads every header field. The honest limit: these are the same 3 templates. For layouts it has never seen, set `EXTRACTION_PROVIDER=openai` or `anthropic` — the LLM path returns the same contract, every value must be found in the document text (otherwise its confidence is capped at 0.6 so it goes to review), invalid answers get one repair retry, and any failure falls back to the heuristics.

## Configuration

Everything has a working default; see [`.env.example`](.env.example).

| Variable | Default | |
|---|---|---|
| `EXTRACTION_PROVIDER` | `mock` | `openai` (`OPENAI_API_KEY`) or `anthropic` (`ANTHROPIC_API_KEY`, model `claude-opus-5-5`) |
| `NOTIFY_CHANNEL` | `dev` | `slack` (`SLACK_WEBHOOK_URL`) or `email` (`SMTP_URL`, `NOTIFY_EMAIL_TO`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SHEETS_SPREADSHEET_ID` | — | Enables the Google Sheets export target (choose it in Settings) |
| `STORAGE_DRIVER` | `local` | `s3` for any S3-compatible store (`S3_BUCKET`, `S3_ENDPOINT`, keys) |
| `INTERNAL_API_SECRET`, `JWT_SECRET`, `N8N_ENCRYPTION_KEY` | dev values | Change for anything public |

Thresholds, auto-approval, the approval limit and the export target are runtime settings (Settings page, admin only). For a real inbox, add an IMAP credential in n8n and activate workflow 02b.

## Development

```bash
make check            # lint + typecheck (api, extractor, seed) and all tests
make test-api         # 66 API tests (needs the compose Postgres)
make test-extractor   # 42 extractor tests incl. OCR, in the extractor's Docker dev image
make test-seed        # 7 generator tests
make e2e              # n8n end-to-end against the running, seeded stack (re-seed afterwards)
make eval             # docs/accuracy.md
make n8n-reload       # after editing n8n/workflows/*.json
```

The n8n e2e test validates every workflow JSON (structure, connections, reachability, auth, error workflow) and drives the live stack: upload webhook → `NEEDS_REVIEW` with the bank-change flag and an anomaly notification; the same file again → duplicate; an e-mail with an ignored attachment; approval → export, and a simulated outage → 3 attempts → FAILED + notification → retry → exported. CI runs all of it on every push.

Layout: [`api/`](api) (Hono + Drizzle, `src/server/rules` for the rule engine), [`extractor/`](extractor) (FastAPI, `app/providers`), [`n8n/`](n8n), [`seed/`](seed) (invoice generator), [`docs/architecture.md`](docs/architecture.md), [`DECISIONS.md`](DECISIONS.md).
