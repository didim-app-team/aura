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


_FINAL = {
    "object": "chat.completion",
    "choices": [{"index": 0, "message": {"role": "assistant", "content": "서울 맑음"}, "finish_reason": "stop"}],
}


def _delta(t: str) -> str:
    import json as _json

    return "data: " + _json.dumps(
        {"object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": t}}]},
        ensure_ascii=False,
    )


def _sse_lines():
    import json as _json

    return [_delta("서울"), "", _delta(" 맑음"), "", "data: " + _json.dumps(_FINAL, ensure_ascii=False), "", "data: [DONE]"]


@pytest.mark.asyncio
async def test_consume_chat_sse_deltas_and_final():
    from client import consume_chat_sse

    async def lines():
        for line in _sse_lines():
            yield line

    seen: list[str] = []
    body = await consume_chat_sse(lines(), seen.append)
    assert seen == ["서울", " 맑음"]
    assert body == _FINAL


@pytest.mark.asyncio
async def test_stream_with_on_delta_reads_sse(monkeypatch):
    sent: list[dict] = []

    class FakeStreamResp:
        status_code = 200
        headers = {"content-type": "text/event-stream"}

        async def aiter_lines(self):
            for line in _sse_lines():
                yield line

    class FakeCtx:
        async def __aenter__(self):
            return FakeStreamResp()

        async def __aexit__(self, *a):
            return None

    class FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return None

        def stream(self, method, url, *, headers=None, json=None):
            sent.append(json)
            return FakeCtx()

    monkeypatch.setattr("httpx.AsyncClient", FakeClient)
    client = create_llm_gateway_client(base_url="http://aura-llm-gateway.aura.svc:8080")
    seen: list[str] = []

    async def on_delta(d):
        seen.append(d)

    out = await client.chat_completions(
        {"tenant_id": "t", "model": "m", "messages": [], "stream": True, "on_delta": on_delta}
    )
    assert sent[0]["stream"] is True and "on_delta" not in sent[0]
    assert seen == ["서울", " 맑음"]
    assert out == {"status": 200, "body": _FINAL}


@pytest.mark.asyncio
async def test_stream_falls_back_to_json_body(monkeypatch):
    import json as _json

    class FakeJsonResp:
        status_code = 200
        headers = {"content-type": "application/json"}

        async def aread(self):
            return _json.dumps(_FINAL).encode()

    class FakeCtx:
        async def __aenter__(self):
            return FakeJsonResp()

        async def __aexit__(self, *a):
            return None

    class FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return None

        def stream(self, method, url, *, headers=None, json=None):
            return FakeCtx()

    monkeypatch.setattr("httpx.AsyncClient", FakeClient)
    client = create_llm_gateway_client(base_url="http://aura-llm-gateway.aura.svc:8080")
    seen: list[str] = []
    out = await client.chat_completions(
        {"tenant_id": "t", "model": "m", "messages": [], "stream": True, "on_delta": seen.append}
    )
    assert seen == []
    assert out == {"status": 200, "body": _FINAL}


@pytest.mark.asyncio
async def test_trace_context_goes_as_headers_only():
    """agent-observability-phoenix.md §2 — the Gateway's LLM span joins the run's trace."""
    seen = {}

    async def transport(req):
        seen.update(req)
        return {"status": 200, "body": {}}

    client = create_llm_gateway_client(base_url="http://aura-llm-gateway.aura.svc:8080", transport=transport)
    await client.chat_completions({"tenant_id": "t", "model": "m", "messages": []})
    assert "traceparent" not in seen["headers"]

    tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    await client.chat_completions(
        {"tenant_id": "t", "model": "m", "messages": [], "traceparent": tp, "session_id": "s1", "run_id": "r1"}
    )
    assert seen["headers"]["traceparent"] == tp
    assert seen["headers"]["x-aura-session-id"] == "s1"
    assert seen["headers"]["x-aura-run-id"] == "r1"
    assert "traceparent" not in seen["body"] and "run_id" not in seen["body"]
    assert "x-aura-capture-content" not in seen["headers"]

    # Tenant content-capture opt-in (agent-observability-phoenix.md §4): True only.
    await client.chat_completions({"tenant_id": "t", "model": "m", "messages": [], "capture_content": True})
    assert seen["headers"]["x-aura-capture-content"] == "true"
    assert "capture_content" not in seen["body"]
    await client.chat_completions({"tenant_id": "t", "model": "m", "messages": [], "capture_content": "true"})
    assert "x-aura-capture-content" not in seen["headers"]
