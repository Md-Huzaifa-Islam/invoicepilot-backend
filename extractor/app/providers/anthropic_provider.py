"""Claude extraction through the official SDK: page images + numbered text lines in, JSON out.

Structured outputs (`output_config.format`) constrain the answer to RESPONSE_SCHEMA. The
server-side `fallbacks: "default"` option re-runs a request on Anthropic's recommended fallback
model if the primary model's safety classifiers decline it; a refusal that survives the chain
raises, and the pipeline falls back to the heuristic extractor.
"""

from __future__ import annotations

from typing import Any, Literal

import anthropic
from anthropic.types.beta import (
    BetaContentBlockParam,
    BetaImageBlockParam,
    BetaMessageParam,
    BetaOutputConfigParam,
    BetaTextBlock,
)

from ..documents import Document
from ..schema import Fields, LineItem
from . import llm

Effort = Literal["low", "medium", "high"]


def _png(b64: str) -> BetaImageBlockParam:
    return {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64}}


class ExtractionRefused(RuntimeError):
    pass


class AnthropicProvider:
    def __init__(self, api_key: str, model: str, effort: Effort = "low", client: Any | None = None) -> None:
        self.model = model
        self.effort = effort
        self.name = f"anthropic:{model}"
        self.client = client or anthropic.Anthropic(api_key=api_key, max_retries=2, timeout=120)
        self._data = b""
        self._mime = ""

    def bind(self, data: bytes, mime: str) -> AnthropicProvider:
        self._data, self._mime = data, mime
        return self

    def extract(self, doc: Document) -> tuple[Fields, list[LineItem], list[str]]:
        return llm.run(doc, self._data, self._mime, self._call)

    def _call(self, prompt: llm.Prompt, previous: str | None, errors: str | None) -> str:
        # Pages are rendered as PNG by llm.build_prompt.
        content: list[BetaContentBlockParam] = [_png(b64) for _, b64 in prompt.images]
        content.append({"type": "text", "text": prompt.text})
        messages: list[BetaMessageParam] = [{"role": "user", "content": content}]
        if previous is not None:
            # Append-only repair turn: the earlier answer stays, the errors follow it.
            messages += [
                {"role": "assistant", "content": previous},
                {
                    "role": "user",
                    "content": f"That answer failed validation: {errors}. Return the corrected JSON object.",
                },
            ]
        output_config: BetaOutputConfigParam = {
            "effort": self.effort,
            "format": {"type": "json_schema", "schema": llm.RESPONSE_SCHEMA},
        }
        response = self.client.beta.messages.create(
            model=self.model,
            max_tokens=16000,
            system=prompt.system,
            messages=messages,
            output_config=output_config,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
        if response.stop_reason == "refusal":
            raise ExtractionRefused("the model declined to extract this document")
        if response.stop_reason == "max_tokens":
            raise RuntimeError("the model's answer was cut off (max_tokens)")
        # A fallback block may precede the answer when another model took over.
        return next(b.text for b in response.content if isinstance(b, BetaTextBlock))
