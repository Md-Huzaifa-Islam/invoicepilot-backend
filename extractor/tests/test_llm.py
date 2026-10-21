"""LLM providers with faked transports: request shape, verification, repair and fallback."""

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
from anthropic.types.beta import BetaTextBlock

from app.pipeline import extract
from app.providers.anthropic_provider import AnthropicProvider
from app.providers.openai_provider import OpenAIProvider

from .conftest import file_of


def answer(**overrides: Any) -> dict[str, Any]:
    """A correct answer for seed invoice NW-2 (line numbers are looked up loosely)."""
    base = {
        name: {"value": None, "confidence": 0.9, "line": None}
        for name in (
            "vendorName",
            "vendorTaxId",
            "invoiceNumber",
            "invoiceDate",
            "dueDate",
            "currency",
            "subtotal",
            "tax",
            "total",
            "poNumber",
            "paymentTerms",
            "bankAccount",
        )
    }
    base["bankDetailsPresent"] = {"value": True, "confidence": 0.95, "line": None}
    base["lineItems"] = []
    base.update(overrides)
    return base


class FakeMessages:
    def __init__(self, replies: list[tuple[str, str]]) -> None:
        self.replies = replies
        self.calls: list[dict[str, Any]] = []

    def create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        stop, text = self.replies.pop(0)
        block = BetaTextBlock.model_construct(type="text", text=text, citations=None)
        return SimpleNamespace(stop_reason=stop, content=[block])


def fake_anthropic(replies: list[tuple[str, str]]) -> tuple[Any, FakeMessages]:
    messages = FakeMessages(replies)
    return SimpleNamespace(beta=SimpleNamespace(messages=messages)), messages


def provider(client: Any, data: bytes, mime: str) -> AnthropicProvider:
    return AnthropicProvider("test-key", "claude-opus-5-5", client=client).bind(data, mime)


def test_anthropic_request_shape_and_verification(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-2")
    expected = next(e for e in manifest["invoices"] if e["key"] == "NW-2")["expected"]
    reply = answer(
        invoiceNumber={"value": expected["invoiceNumber"], "confidence": 0.99, "line": 2},
        total={"value": expected["total"], "confidence": 0.99, "line": None},
        # Not printed anywhere on the invoice: must be capped.
        vendorTaxId={"value": "99-0000000", "confidence": 0.99, "line": 3},
    )
    client, calls = fake_anthropic([("end_turn", json.dumps(reply))])
    result = extract(data, mime, provider(client, data, mime))

    req = calls.calls[0]
    assert req["model"] == "claude-opus-5-5"
    assert req["output_config"]["format"]["type"] == "json_schema"
    assert req["fallbacks"] == "default" and "server-side-fallback-2026-07-01" in req["betas"]
    content = req["messages"][0]["content"]
    assert content[0]["type"] == "image" and content[-1]["type"] == "text"
    assert "[L0]" in content[-1]["text"]

    f = result.fields
    assert result.extracted_by == "anthropic:claude-opus-5-5"
    assert f.invoice_number.value == expected["invoiceNumber"] and f.invoice_number.bbox is not None
    assert f.invoice_number.confidence == 0.99
    assert f.total.bbox is not None  # found even without a cited line
    assert f.vendor_tax_id.confidence == 0.6 and f.vendor_tax_id.bbox is None
    assert any("vendorTaxId: value not found" in w for w in result.warnings)


def test_anthropic_repair_retry(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-2")
    bad = answer(invoiceDate={"value": "Sep 16, 2026", "confidence": 0.9, "line": 3})
    good = answer()
    client, calls = fake_anthropic([("end_turn", json.dumps(bad)), ("end_turn", json.dumps(good))])
    result = extract(data, mime, provider(client, data, mime))
    assert len(calls.calls) == 2
    repair = calls.calls[1]["messages"]
    assert repair[1] == {"role": "assistant", "content": json.dumps(bad)}
    assert "YYYY-MM-DD" in repair[2]["content"]
    assert result.extracted_by.startswith("anthropic")
    assert any("repaired" in w for w in result.warnings)


def test_anthropic_refusal_falls_back_to_heuristics(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-2")
    client, _ = fake_anthropic([("refusal", "")])
    result = extract(data, mime, provider(client, data, mime))
    assert result.extracted_by == "mock (fallback from anthropic:claude-opus-5-5)"
    assert result.fields.total.value is not None
    assert "ExtractionRefused" in result.warnings[0]


def test_twice_invalid_answer_falls_back(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "NW-2")
    client, _ = fake_anthropic([("end_turn", "not json"), ("end_turn", "{}")])
    result = extract(data, mime, provider(client, data, mime))
    assert result.extracted_by.startswith("mock (fallback")


def test_openai_request_shape(seed_set: Path, manifest: dict) -> None:
    data, mime = file_of(seed_set, manifest, "HF-1")
    seen: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        msg = {
            "role": "assistant",
            "content": json.dumps(answer(currency={"value": "EUR", "confidence": 0.97, "line": None})),
        }
        return httpx.Response(200, json={"choices": [{"message": msg}]})

    client = httpx.Client(base_url="https://api.openai.test/v1", transport=httpx.MockTransport(handler))
    result = extract(data, mime, OpenAIProvider("k", "gpt-4.1-mini", client=client).bind(data, mime))
    body = seen[0]
    assert body["response_format"]["json_schema"]["strict"] is True
    assert body["messages"][0]["role"] == "system"
    assert body["messages"][1]["content"][0]["type"] == "image_url"
    assert result.fields.currency.value == "EUR" and result.fields.currency.bbox is not None
