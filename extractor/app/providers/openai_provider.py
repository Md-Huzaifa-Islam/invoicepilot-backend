"""OpenAI extraction over HTTP (Chat Completions, strict JSON-schema response format)."""

from __future__ import annotations

from typing import Any

import httpx

from ..documents import Document
from ..schema import Fields, LineItem
from . import llm


class OpenAIProvider:
    def __init__(self, api_key: str, model: str, client: httpx.Client | None = None) -> None:
        self.model = model
        self.name = f"openai:{model}"
        self.client = client or httpx.Client(
            base_url="https://api.openai.com/v1",
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=120,
        )
        self._data = b""
        self._mime = ""

    def bind(self, data: bytes, mime: str) -> OpenAIProvider:
        self._data, self._mime = data, mime
        return self

    def extract(self, doc: Document) -> tuple[Fields, list[LineItem], list[str]]:
        return llm.run(doc, self._data, self._mime, self._call)

    def _call(self, prompt: llm.Prompt, previous: str | None, errors: str | None) -> str:
        content: list[dict[str, Any]] = [
            {"type": "image_url", "image_url": {"url": f"data:{mt};base64,{b64}"}}
            for mt, b64 in prompt.images
        ]
        content.append({"type": "text", "text": prompt.text})
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": prompt.system},
            {"role": "user", "content": content},
        ]
        if previous is not None:
            messages += [
                {"role": "assistant", "content": previous},
                {
                    "role": "user",
                    "content": f"That answer failed validation: {errors}. Return the corrected JSON object.",
                },
            ]
        res = self.client.post(
            "/chat/completions",
            json={
                "model": self.model,
                "messages": messages,
                "response_format": {
                    "type": "json_schema",
                    "json_schema": {"name": "invoice", "strict": True, "schema": llm.RESPONSE_SCHEMA},
                },
            },
        )
        res.raise_for_status()
        choice = res.json()["choices"][0]
        if choice["message"].get("refusal"):
            raise RuntimeError(f"the model refused: {choice['message']['refusal']}")
        return str(choice["message"]["content"])
