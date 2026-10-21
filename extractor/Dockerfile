# syntax=docker/dockerfile:1.7
# Build context: the backend repo root (the dev stage also needs ../seed for test fixtures).
FROM python:3.12-slim-bookworm AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never \
    VIRTUAL_ENV=/app/.venv PATH=/app/.venv/bin:$PATH
RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY --from=ghcr.io/astral-sh/uv:0.13.1 /uv /usr/local/bin/uv
COPY seed/pyproject.toml /seed/pyproject.toml
COPY extractor/pyproject.toml extractor/uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    sed -i 's#path = "../seed"#path = "/seed"#' pyproject.toml \
    && uv sync --frozen --no-dev --no-install-project

# Test image: dev dependencies + the seed generator, sources mounted or copied.
FROM deps AS dev
COPY seed /seed
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-install-project
COPY extractor ./
RUN sed -i 's#path = "../seed"#path = "/seed"#' pyproject.toml
CMD ["pytest"]

FROM base AS runtime
RUN groupadd --system app && useradd --system --gid app --home /app app
COPY --from=deps /app/.venv /app/.venv
COPY --chown=app:app extractor/app ./app
USER app
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health').status==200 else 1)"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
