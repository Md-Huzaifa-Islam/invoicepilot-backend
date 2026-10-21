# Decisions

One line per decision, with the reason. Spec: `requirements/PROJECT_REQUIREMENTS.md`.

## Layout
- Frontend and backend are separate repositories that share no code (owner's layout). The spec's single Next.js app is split: this repo holds the API (the spec's Route Handlers, in `api/`), the FastAPI extractor, the n8n workflows, the seed generator and the compose stack; `invoicepilot-frontend` holds every page. Types the UI needs are duplicated there.
- Repo layout follows spec §11 with `api/` in place of `web/`: `extractor/`, `api/`, `n8n/workflows/*.json` + `n8n/init.sh`, `seed/`, `inbox-drop/`, `exports/`, `docs/`.
- Python projects use uv (`extractor/`, `seed/`), Node uses pnpm (`api/`).

## Extraction
- Output: every field is `{value, confidence, sourceText, bbox}`; bboxes are `{page, x0, y0, x1, y1}` normalised to the page (0–1, top-left origin) so the viewer can draw them at any zoom. Money and quantities are decimal strings.
- Two extra fields beyond the spec list: `bankAccount` (normalised IBAN / routing-account) — the bank-change fraud rule needs the account itself, not only `bankDetailsPresent`; line items carry a confidence per cell and a row bbox.
- Text vs scan: a PDF page with < 25 extractable characters is OCR'd (rendered at 300 dpi). Images always go through OCR.
- OCR clean-up (measured on the 5 seed scans): median denoise at native resolution, upscale to ~300 dpi, projection-profile deskew (±5°, 0.05° steps), invert dark bands and flatten the background (local median on a downscaled copy), Tesseract `--oem 1 --psm 3`, drop words under 20% confidence. Without the band handling the white-on-colour letterheads were unreadable (75% → 100% field accuracy on scans).
- The deskew angle is returned per page and `/render` applies the same rotation, so boxes line up with what the viewer shows. Page images come from the extractor's `/render` (pypdfium2); the API caches them.
- Mock provider = deterministic heuristics: the value is found next to, after, or under its label (column-aligned), tables from the header row, arithmetic cross-checks raise amount confidence. Confidence = how it was found × OCR word confidence; an unfound field gets 0.
- Vendor names without a legal suffix get 0.88 (above the 0.85 threshold on clean PDFs); with a suffix 0.95.
- Accuracy is reported on the seed set and on two held-out sets from other generator seeds (different items, amounts, dates, scan noise), because the heuristics were tuned on the seed set. Same templates, so this measures robustness, not unseen layouts — that is what the LLM providers are for.
- LLM providers: page images + numbered text lines in, JSON-schema structured output; each value cites its line. Answers are validated (ISO dates, decimals) with one repair retry that appends the errors. Values not found in the document text are capped at confidence 0.6 (hallucination guard). Any provider error or refusal falls back to the heuristics and says so in `extractedBy` and `warnings`.
- Anthropic: official `anthropic` SDK, `claude-opus-5-5` (overridable), `output_config.effort: low` (field reading, not reasoning), `output_config.format` JSON schema, server-side `fallbacks: "default"`. OpenAI: Chat Completions over httpx with a strict JSON schema, `gpt-4.1-mini` by default.
- Vendor fuzzy matching: rapidfuzz is Python but validation runs in the Node API (spec §7: "validation runs in the app"); see the API section.

## Seed data
- The generator is deterministic for (seed, anchor date) and dates are relative to the anchor, so `make seed` produces invoices dated around today and tests regenerate fixed fixtures (no binaries committed).
- 8 vendors, 3 layouts (classic US, modern colour band with labels above values, compact key/value grid with EU number format), 40 invoices: 30 processed at seed time, 10 left in `inbox-drop/pending`. Scenario map is in `seed/invoicegen/plan.py`.
- One vendor (Verdant Catering) is deliberately missing from the vendor master to exercise the new-vendor flag.
- The fraud scenario uses a checksum-valid IBAN (a real redirection attempt would), so it is caught by the bank-change rule, not by a checksum failure.

## API (`api/`)
- Hono on Node 24 + Drizzle 0.45 + Zod 3 (same proven stack as MissedCall AI). No Redis: n8n is the orchestrator, so the API has no queues; the login rate limit is in-memory (single API process).
- n8n ↔ API: one shared secret (`INTERNAL_API_SECRET`) in the `x-internal-secret` header both ways; n8n holds it as an imported Header Auth credential, not in workflow JSON.
- n8n stores files through the API (`POST /api/internal/documents`) instead of writing them itself, so the `StorageProvider` (local volume / any S3-compatible store) and the sha256 duplicate check live in one place. A byte-identical file returns `{duplicate: true}` with the original's ids (HTTP 200) and is logged on the original's timeline.
- Invoice is created RECEIVED together with its Document; `POST /api/internal/invoices` stores the extractor output (EXTRACTED), validates and routes in one call (spec §7: "validation runs in the app").
- Vendor matching: `fuzzball` token-set ratio (same algorithm as rapidfuzz `token_set_ratio`) at ≥ 88, after normalising "&"→"and" and punctuation; an exact tax-ID match wins. Running it in-process keeps live re-validation fast (no hop to the Python service per keystroke).
- Money is compared in integer cents; tolerance is ±1 cent inclusive (0.01 off passes, 0.02 fails).
- Rules (red = error, amber = warning): required fields, line items vs subtotal, subtotal + tax vs total, due ≥ invoice date, invoice date not in the future, duplicate vendor+number (normalised), duplicate vendor+total within 7 days (inclusive), total > 3× vendor average (exactly 3× passes), bank account fingerprint ≠ vendor record, missing PO when required (all red); vendor not in master (amber). Any failed rule — red or amber — blocks auto-approval.
- Routing: auto-approve only when every field (and line-item cell) is ≥ the threshold (default 0.85, inclusive) and no rule fails; auto-approved totals above the approval limit (default 5,000, in the invoice currency) go to PENDING_ADMIN.
- Approval chain: a clerk approving above the limit moves the invoice to PENDING_ADMIN; only an admin approves from there. An admin approving directly from NEEDS_REVIEW is a single approval.
- Approving while rules still fail requires an override reason (stored on the review action). "Add vendor to master" on approval clears the new-vendor flag.
- Bank details are stored only as a sha256 fingerprint + last 4 characters. Approval stores the account for a vendor that has none on file, but never overwrites one (an approved bank change must be updated deliberately in Vendors).
- Reviewer edits get confidence 1.0 and `edited: true`; each changed value (fields and line-item cells) is a Correction row with before/after. The extractor's original output is kept in `invoices.extracted`.
- Field accuracy (dashboard) = 1 − corrected fields ÷ (13 × invoices whose review finished: approved, pending admin, exported, rejected). Auto-approved invoices count as correct, which is the point of auto-approval; "anomalies caught" counts what the first validation flagged (from pipeline events), so a later fix doesn't erase it.
- Export: the API runs the `ExportProvider` (CSV default, Google Sheets via service-account JWT, Xero interface stub) when workflow 03 calls it; n8n owns retries, status reporting and the failure notification. Every attempt is logged; a successful attempt makes later calls return the same reference, so a retry after a lost response can't write a second row. After 3 failed attempts the invoice is FAILED with the error, and "Retry export" puts it back to APPROVED.
- Settings → "Simulate export outage" makes the export target fail on purpose, so the retry + notification path can be demonstrated without breaking anything.
- Notifications are composed by the API (anomaly, due within 3 days, daily digest, export failed, workflow error) and delivered through a channel (dev inbox by default, Slack webhook, SMTP); every one is stored. n8n decides *when* (webhook, hourly and daily crons). Repeats are suppressed (anomaly 1/h per invoice, due-soon 1/day per invoice, digest 1/day).
- Page images for the viewer: the API asks the extractor's `/render` with the stored deskew angle and caches the PNG in storage.
- Email simulator writes `inbox-drop/incoming/<folder>/` with the attachments and `message.json` last (temp name + rename), so the folder watcher never reads a half-written message. When n8n logs the e-mail, the API moves the folder to `processed/`.
- Ports: Postgres 5450, API 4060, extractor 8060, n8n 5678, web 3060; network `invoicepilot-net`. Postgres 17 (n8n 2.44 warns that 16 is outside its supported range).
