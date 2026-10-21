# Architecture

## Services

| Service | Image | Role |
|---|---|---|
| `postgres` | postgres:17-alpine | App tables (Drizzle) and n8n's own `n8n` schema |
| `extractor` | Python 3.12, FastAPI, Tesseract | `POST /extract` (fields + confidence + boxes), `POST /render` (page image), `GET /health` |
| `n8n` | n8nio/n8n:2.44.4 | Orchestrator: intake (upload webhook, mailbox folder watcher, IMAP), processing, export, notifications, error handling |
| `n8n-init` | same | One-shot: imports the shared-secret credential and `n8n/workflows/*.json`, publishes the active ones (skipped when unchanged) |
| `n8n-setup` | same | One-shot: creates the n8n owner and a read-only public-API key for the app |
| `api` | Node 24, Hono, Drizzle | Documents and storage, rules + routing, review, exports, notifications, dashboard, the n8n-facing internal API |
| `web` (frontend repo) | Next.js 15 | Review UI; proxies to the API |

## Flow

```mermaid
flowchart LR
  subgraph Intake
    U[Upload page] -->|multipart| API1[API /upload]
    API1 -->|webhook + secret| W01[01 Intake: upload]
    SIM[Email simulator / IMAP 02b] -->|folder in inbox-drop/incoming| W02[02 Intake: e-mail]
  end
  W01 -->|store file, sha256 check| DOC[(Document + Invoice RECEIVED)]
  W02 -->|claim folder, store each PDF/PNG/JPG| DOC
  W01 --> W10[10 Process document]
  W02 --> W10
  W10 -->|download file| API2[API internal]
  W10 -->|/extract| EX[Extractor: text layer or OCR → fields + confidence + boxes]
  EX --> W10
  W10 -->|POST results| RULES[API: validate + route]
  RULES -->|anomalies| W04[04 Notifications]
  RULES -->|APPROVED| W03[03 Export]
  RULES -->|NEEDS_REVIEW / PENDING_ADMIN| UI[Review UI]
  UI -->|approve| W03
  W03 -->|3 attempts| EXP[CSV / Google Sheets / Xero stub]
  W03 -->|failed| W04
  CRON[Hourly due-soon, daily digest] --> W04
  W04 --> NOTIF[Dev inbox / Slack / e-mail]
  ERR[99 Error handler] -.-> NOTIF
```

## Status lifecycle

```
RECEIVED ──extract──▶ EXTRACTED ──validate──▶ APPROVED ─────────export──▶ EXPORTED
                                     │            ▲  └─3 failures──▶ FAILED ─retry─┘
                                     ├──▶ PENDING_ADMIN ─admin──┘
                                     └──▶ NEEDS_REVIEW ─approve─┘ (above limit → PENDING_ADMIN)
                                                       └─reject / duplicate──▶ REJECTED
extraction error ──▶ FAILED
```

## Extraction

1. **Load.** A PDF page with a text layer (≥ 25 characters) is read with pdfplumber; otherwise the page is rendered at 300 dpi and OCR'd. Images always go through OCR.
2. **OCR clean-up.** Median denoise at native resolution, upscale to ~300 dpi, deskew by maximising the row-profile variance (±5°, 0.05° steps), invert dark bands (white-on-colour letterheads) and flatten the background, Tesseract LSTM, drop words under 20% confidence. The angle is returned per page; `/render` applies it so boxes line up in the viewer.
3. **Fields.** The heuristic provider finds each value next to, after, or under its label (column-aligned), parses US and EU number formats and five date formats, reads tables from the header row, and recognises IBANs (checksum-validated), US routing/account and Canadian transit/institution/account numbers.
4. **Confidence.** How the value was found × the OCR confidence of its words; amounts get a boost when the line items add up to the subtotal and subtotal + tax = total. A field that isn't found gets 0.
5. **LLM providers** (OpenAI, Anthropic): page images + numbered text lines → JSON schema; validation + one repair retry; every value must be found in the document text, otherwise its confidence is capped at 0.6; any failure falls back to the heuristics.

## Rules and routing (API)

All in `api/src/server/rules/engine.ts` (pure functions, unit-tested at the tolerance edges). The same engine runs when an invoice arrives and, for the review screen, on unsaved edits.

| Rule | Severity | Fires when |
|---|---|---|
| Required fields | red | vendor, number, date or total missing |
| Line items vs subtotal | red | off by more than 0.01 |
| Subtotal + tax vs total | red | off by more than 0.01 |
| Due date / invoice date | red | due before issue; issued in the future |
| Duplicate number | red, anomaly | same vendor + invoice number (ignoring case and punctuation) |
| Possible duplicate | red, anomaly | same vendor + same total, dated within 7 days |
| Unusual total | red, anomaly | more than 3× the vendor's average |
| Bank details changed | red, anomaly | account fingerprint ≠ the vendor record |
| Missing PO | red | the vendor requires one |
| New vendor | amber | no vendor-master match (tax ID, or token-set similarity ≥ 88 over name and aliases) |

An invoice is approved automatically only when every field and line-item cell is at or above the confidence threshold (0.85) **and** no rule fails; above the approval limit (5,000) it goes to a finance admin instead. Everything else goes to `NEEDS_REVIEW` with the reasons. Byte-identical files never become a second invoice: the sha256 check at intake answers with the original.

## Security

- n8n ↔ API: shared secret in `x-internal-secret`, held by n8n as a credential (not in workflow JSON); constant-time comparison.
- Users: JWT (12 h) issued by the API; the web app keeps it in the encrypted Auth.js cookie and proxies requests, so the browser never holds it. CLERK / ADMIN roles (admin: approvals above the limit, vendors, settings).
- Bank accounts are stored only as a sha256 fingerprint + last 4 characters; approving a changed account never overwrites the vendor record.
- Uploaded files are identified by their bytes (magic numbers), not the client's content type; path handling in the mailbox and storage rejects traversal.

## Extending exports

`ExportProvider` (`api/src/server/exports.ts`) has one method, `export(row) → reference`. The CSV provider appends to `exports/invoices.csv`; the Google Sheets provider appends a row with a service account (JWT bearer flow, `spreadsheets` scope). `XeroProvider` is the documented stub: implement OAuth2 (Xero custom connection), map the row to an `ACCPAY` invoice (Contact by name / tax number, LineItems, DueDate, Reference = PO), `POST /api.xro/2.0/Invoices`, and return the `InvoiceID`. Runs are idempotent per invoice (a successful attempt is never repeated), and workflow 03 handles retries and alerting for any provider.
