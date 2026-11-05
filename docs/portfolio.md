# InvoicePilot — portfolio material

Everything here is real and measured on the seeded demo, except the items marked **TODO (owner)**, which need accounts, keys or recordings.

## Upwork title

InvoicePilot: AI Invoice Processing Automation | n8n, FastAPI, OCR, OpenAI, Google Sheets

## Live demo

**https://invoicepilot.huzaifaswe.com** (password `Demo1234!` for every account): `admin@invoicepilot.dev`, `clerk@invoicepilot.dev`.

Runs on the owner's VPS with seeded demo data and mock providers (no real SMS, email, payments or LLM calls), and the demo data resets nightly.

## Case study

**Problem.** Accounts-payable teams type invoices into spreadsheets by hand. It's slow, and duplicates or fraudulent bank-detail changes slip through.

**Approach.** n8n orchestrates intake from e-mail and upload, a FastAPI service extracts fields with OCR + AI and a confidence per field, and business rules catch math errors, duplicates and anomalies. Uncertain invoices go to a review screen — the invoice on one side, the extracted fields on the other, each field's box highlighted on the document — before export to Google Sheets or CSV.

**Result.** **72%** of invoices auto-processed (28 of 39, arrival to export in under a second), **100%** field accuracy on the demo invoices (99.8–100% on held-out sets, no API keys), and **100%** of seeded duplicates and fraud signals caught before export: an identical re-sent file, a re-sent invoice number, a re-issued invoice with the same total, a changed bank account, an 11× total, two math errors and a missing PO.

Measured with `make seed` + the 10 demo invoices sent through the Email simulator; accuracy by `make eval` (`docs/accuracy.md`).

> With an OpenAI or Anthropic key, `EXTRACTION_PROVIDER=openai|anthropic` reads layouts the heuristics were never tuned on; its accuracy can be measured the same way (`python -m app.evaluate` with that provider). TODO (owner).

## Loom script (70 s)

1. **Email simulator**: attach the 10 demo invoices (+ a .docx), send.
2. **Workflows** page (or the n8n editor): executions of 02 → 10 → 03/04 run.
3. **Inbox**: four went straight to export; six wait with reasons (bank details changed, possible duplicate, missing PO, total mismatch, unusual total, a low-confidence scan).
4. Open **Bluepeak BPC-2026-0223**: "Bank details changed … confirm by phone". Click *Bank account* → the IBAN is highlighted on the invoice.
5. Open **Helios HFM/26/0432**: fix the total, the checks turn green as you type, press **A** → exported.
6. **Exports**: the row in `invoices.csv` (or the Google Sheet).
7. **Dashboard**: auto-approval rate, field accuracy from corrections, anomalies caught.

## Screenshots (real, from the seeded demo)

- Frontend repo `docs/screenshots/` (light, and `*-dark.png`): `inbox`, `review-bank-change`, `review-scanned`, `review-math-error`, `review-timeline`, `dashboard`, `workflows`, `exports`, `email-simulator`, `dev-inbox`, `vendors`, `settings`, `upload`, `login` (`node scripts/screenshots.mjs`).
- This repo `docs/screenshots/`: n8n canvases `n8n-01…n8n-99` and `n8n-executions` (`node scripts/n8n-screenshots.mjs` in the frontend repo).

## TODO (owner)

| Item | Where it goes | Status |
|---|---|---|
| Live demo URL | here | Done (2026-11-06): https://invoicepilot.huzaifaswe.com |
| Loom video URL (script above) | here + Upwork | TODO (owner) |
| Hero GIF: e-mail dropped → n8n executions → flagged invoice with the box highlighted | `invoicepilot-frontend/docs/hero.gif`, top of both READMEs | TODO (owner) |
| OpenAI and/or Anthropic API key | backend `.env`: `EXTRACTION_PROVIDER` + key; then measure LLM accuracy on held-out/unseen layouts | TODO (owner) |
| Google service account + spreadsheet (for the "row appears in Google Sheet" shot) | backend `.env`: `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SHEETS_SPREADSHEET_ID`; Settings → Export target | TODO (owner) |
| A real mailbox (IMAP credentials) | n8n → Credentials → IMAP, select it in workflow 02b and activate | TODO (owner) |
| Slack webhook or SMTP for real notifications | backend `.env`: `NOTIFY_CHANNEL` + `SLACK_WEBHOOK_URL` or `SMTP_URL` | TODO (owner) |
| Frontend CI e2e on private repos | frontend repo: secret `BACKEND_REPO_TOKEN` + variable `E2E_WITH_TOKEN=true` | TODO (owner) |
| Repo visibility (public for the portfolio) | GitHub settings, both repos | TODO (owner) |
