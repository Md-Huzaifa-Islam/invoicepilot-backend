from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    extraction_provider: Literal["mock", "openai", "anthropic"] = "mock"
    openai_api_key: str | None = None
    openai_model: str = "gpt-4.1-mini"
    anthropic_api_key: str | None = None
    anthropic_model: str = "claude-opus-5-5"
    anthropic_effort: Literal["low", "medium", "high"] = "low"
    max_upload_mb: int = 20
    log_level: str = "INFO"

    @model_validator(mode="after")
    def _keys(self) -> Settings:
        if self.extraction_provider == "openai" and not self.openai_api_key:
            raise ValueError("EXTRACTION_PROVIDER=openai needs OPENAI_API_KEY")
        if self.extraction_provider == "anthropic" and not self.anthropic_api_key:
            raise ValueError("EXTRACTION_PROVIDER=anthropic needs ANTHROPIC_API_KEY")
        return self


@lru_cache
def settings() -> Settings:
    return Settings()
