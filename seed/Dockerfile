# syntax=docker/dockerfile:1.7
FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never VIRTUAL_ENV=/app/.venv PATH=/app/.venv/bin:$PATH
WORKDIR /app
COPY --from=ghcr.io/astral-sh/uv:0.13.1 /uv /usr/local/bin/uv
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --no-install-project
COPY invoicegen ./invoicegen
# Invoices dated around today; the 10 "pending" ones also go to the mock mailbox's pending/.
ENTRYPOINT ["python", "-m", "invoicegen", "--out", "/out", "--pending-dir", "/inbox-drop/pending"]
