from __future__ import annotations

from ..settings import Settings
from .base import ExtractionProvider
from .mock import MockProvider


def provider_for(s: Settings, data: bytes, mime: str, name: str | None = None) -> ExtractionProvider:
    """The configured provider; `name` lets a request ask for `mock` explicitly (re-extraction)."""
    choice = name or s.extraction_provider
    if choice == "anthropic" and s.anthropic_api_key:
        from .anthropic_provider import AnthropicProvider

        return AnthropicProvider(s.anthropic_api_key, s.anthropic_model, s.anthropic_effort).bind(data, mime)
    if choice == "openai" and s.openai_api_key:
        from .openai_provider import OpenAIProvider

        return OpenAIProvider(s.openai_api_key, s.openai_model).bind(data, mime)
    return MockProvider()
