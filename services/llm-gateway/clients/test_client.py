"""Default LLM Gateway transport must be async (FastAPI / create_agent.ainvoke)."""

from __future__ import annotations

import urllib.request

import pytest

from client import create_llm_gateway_client


@pytest.mark.asyncio
async def test_default_transport_uses_httpx_not_urllib(monkeypatch):
    calls: list[dict] = []

    class FakeResp:
        status_code = 200
        content = b'{"choices":[{"message":{"content":"ok"}}]}'

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def post(self, url, *, headers=None, json=None):
            calls.append({"url": url, "headers": dict(headers or {}), "json": json})
            return FakeResp()

    monkeypatch.setattr("httpx.AsyncClient", FakeClient)

    def boom(*_a, **_k):
        raise AssertionError("urllib.request.urlopen must not run on default transport")

    monkeypatch.setattr(urllib.request, "urlopen", boom)

    client = create_llm_gateway_client(base_url="http://aura-llm-gateway.aura.svc:8080")
    out = await client.chat_completions(
        {
            "tenant_id": "11111111-1111-4111-8111-111111111111",
            "model": "aura-default",
            "messages": [{"role": "user", "content": "hi"}],
            "route_pin": "simple",
            "max_tokens": 32,
        }
    )

    assert out["status"] == 200
    assert out["body"]["choices"][0]["message"]["content"] == "ok"
    assert len(calls) == 1
    assert calls[0]["url"].endswith("/v1/chat/completions")
    assert calls[0]["headers"]["x-aura-tenant-id"] == "11111111-1111-4111-8111-111111111111"
    assert calls[0]["headers"]["x-aura-route-pin"] == "simple"
    assert calls[0]["json"]["model"] == "aura-default"


@pytest.mark.asyncio
async def test_injectable_transport_still_async():
    seen = {}

    async def transport(req):
        seen.update(req)
        return {"status": 201, "body": {"ok": True}}

    client = create_llm_gateway_client(
        base_url="http://aura-llm-gateway.aura.svc:8080",
        transport=transport,
    )
    out = await client.chat_completions(
        {
            "tenant_id": "11111111-1111-4111-8111-111111111111",
            "model": "m",
            "messages": [],
        }
    )
    assert out["status"] == 201
    assert seen["path"] == "/v1/chat/completions"
