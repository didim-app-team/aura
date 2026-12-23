"""GatewayChatModel streaming: Gateway SSE deltas → AIMessageChunk per piece (parity with Node)."""

from __future__ import annotations

import pytest
from langchain_core.messages import HumanMessage

from llm_gateway_model import create_gateway_chat_model

BASE = "http://aura-llm-gateway.aura.svc.cluster.local:8080"


def _body(content, tool_calls=None):
    msg = {"role": "assistant", "content": content}
    if tool_calls:
        msg["tool_calls"] = tool_calls
    return {"object": "chat.completion", "choices": [{"index": 0, "message": msg}]}


def _model(pieces, body, *, stream=True):
    seen: list[dict] = []

    async def transport(req):
        seen.append(req)
        if stream and req.get("on_delta"):
            for p in pieces:
                req["on_delta"](p)
        return {"status": 200, "body": body}

    return create_gateway_chat_model(base_url=BASE, tenant_id="t", transport=transport), seen


async def _collect(m):
    return [c async for c in m.astream([HumanMessage(content="서울 날씨")])]


def _join(chunks):
    out = chunks[0]
    for c in chunks[1:]:
        out = out + c
    return out


@pytest.mark.asyncio
async def test_streams_one_chunk_per_delta():
    m, seen = _model(["서울은", " 맑음"], _body("서울은 맑음"))
    chunks = await _collect(m)
    assert seen[0]["body"]["stream"] is True
    assert [c.content for c in chunks if c.content] == ["서울은", " 맑음"]
    assert _join(chunks).content == "서울은 맑음"


@pytest.mark.asyncio
async def test_tool_calls_survive_streaming():
    tc = [{"id": "call_1", "type": "function", "function": {"name": "weather", "arguments": '{"latitude": 37.5}'}}]
    m, _ = _model([], _body("", tc))
    msg = _join(await _collect(m))
    assert len(msg.tool_calls) == 1
    assert msg.tool_calls[0]["name"] == "weather"
    assert msg.tool_calls[0]["args"] == {"latitude": 37.5}
    assert msg.tool_calls[0]["id"] == "call_1"


@pytest.mark.asyncio
async def test_json_reply_still_yields_content_once():
    m, _ = _model(["ignored"], _body("캐시 답변"), stream=False)
    chunks = await _collect(m)
    assert [c.content for c in chunks if c.content] == ["캐시 답변"]


@pytest.mark.asyncio
async def test_ainvoke_without_streaming_handler_stays_plain():
    m, seen = _model([], _body("plain"))
    msg = await m.ainvoke([HumanMessage(content="x")])
    assert msg.content == "plain"
    assert not seen[0]["body"].get("stream")


@pytest.mark.asyncio
async def test_trace_context_survives_bind_tools():
    tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    seen: list[dict] = []

    async def transport(req):
        seen.append(req)
        return {"status": 200, "body": _body("ok")}

    m = create_gateway_chat_model(
        base_url=BASE, tenant_id="t", transport=transport, trace={"traceparent": tp, "session_id": "s1", "run_id": "r1"}
    ).bind_tools([])
    await m.ainvoke([HumanMessage(content="x")])
    assert seen[0]["headers"]["traceparent"] == tp
    assert seen[0]["headers"]["x-aura-session-id"] == "s1"
    assert seen[0]["headers"]["x-aura-run-id"] == "r1"
    assert "x-aura-capture-content" not in seen[0]["headers"]

    m = create_gateway_chat_model(
        base_url=BASE, tenant_id="t", transport=transport, trace={"traceparent": tp, "capture_content": True}
    ).bind_tools([])
    await m.ainvoke([HumanMessage(content="x")])
    assert seen[1]["headers"]["x-aura-capture-content"] == "true"
