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
