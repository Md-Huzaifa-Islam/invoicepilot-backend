# InvoicePilot backend. Node tooling runs through pnpm (api/), Python through uv (extractor/, seed/);
# services run in Docker.
DC ?= docker compose
UV ?= uv

.PHONY: up down logs ps seed generate n8n-reload test test-api test-extractor test-seed lint check e2e eval

# Mounted folders must be writable by the containers' users.
up:
	@mkdir -p seed/output && chmod -R a+rwX inbox-drop exports seed/output 2>/dev/null || true
	$(DC) up -d --build --wait

down:
	$(DC) down

logs:
	$(DC) logs -f api n8n extractor

ps:
	$(DC) ps

# 40 invoices dated around today → seed/output (+ 10 into inbox-drop/pending).
generate:
	@mkdir -p seed/output && chmod -R a+rwX seed/output inbox-drop 2>/dev/null || true
	$(DC) --profile tools run --rm --build --user "$$(id -u):$$(id -g)" invoice-generator

# Generate, then replay 30 of them through n8n + extractor + app (needs `make up`).
seed: generate
	$(DC) exec -T -e LOG_LEVEL=warn api node dist/seed/seed.js

# After editing n8n/workflows/*.json: re-import + publish, then restart n8n to activate.
n8n-reload:
	$(DC) run --rm -e FORCE_IMPORT=1 n8n-init
	$(DC) restart n8n

test: test-seed test-extractor test-api

test-api:
	cd api && pnpm test

# OCR tests need Tesseract, so the extractor suite runs in its dev image.
test-extractor:
	docker build -q -f extractor/Dockerfile --target dev -t invoicepilot-extractor:dev . >/dev/null
	docker run --rm invoicepilot-extractor:dev pytest

test-seed:
	cd seed && $(UV) run pytest

lint:
	cd api && pnpm lint && pnpm typecheck
	cd extractor && $(UV) run ruff check . && $(UV) run ruff format --check . && $(UV) run mypy app
	cd seed && $(UV) run ruff check . && $(UV) run ruff format --check . && $(UV) run mypy invoicegen

check: lint test

# End-to-end against the running stack: workflow JSON validity + upload webhook → EXTRACTED/NEEDS_REVIEW.
e2e:
	cd api && pnpm test:e2e

# Mock-extractor accuracy on the seed set → docs/accuracy.md
eval:
	docker build -q -f extractor/Dockerfile --target dev -t invoicepilot-extractor:dev . >/dev/null
	docker run --rm -v "$(CURDIR)/docs:/docs" invoicepilot-extractor:dev sh -c \
	  "python -m invoicegen --out /tmp/seed --anchor 2026-10-21 >/dev/null && python -m app.evaluate /tmp/seed --markdown /docs/accuracy.md"
