"""Token streaming: each model token → one `token` frame (LangGraph `messages` mode); the final
answer text comes from the last `values` state. Parity with nodejs/token-stream.selftest.js."""

from __future__ import annotations

import pytest
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage

from run_turn import run_agent_turn

BASE = "http://aura-llm-gateway.aura.svc.cluster.local:8080"


def _ctx(tokens, **extra):
    async def publish(_rid, frame):
        if frame.get("type") == "token":
            tokens.append(frame["text"])

    base = {
        "run_id": "run-t",
        "stream": True,
        "input": {"text": "서울 날씨"},
        "principal": {"id": "u", "tenant_id": "t"},
        "memory_text": "",
        "cfg": {"a2ui": False},
        "publish_stream": publish,
    }
    base.update(extra)
    return base


@pytest.mark.asyncio
async def test_messages_mode_chunks_become_tokens():
    tokens: list[str] = []
    modes: list = []

    def create_agent(_args):
        class Agent:
            async def astream(self, payload, stream_mode=None):
                modes.append(stream_mode)
                meta = {"langgraph_node": "model", "langgraph_checkpoint_ns": "model:1"}
                yield ("messages", (AIMessageChunk(content="서울은"), meta))
                yield ("messages", (ToolMessage(content='{"t":7}', tool_call_id="c"), {"langgraph_node": "tools"}))
                yield ("messages", (AIMessageChunk(content="nested"), {"langgraph_checkpoint_ns": "tools:1|model:2"}))
                yield ("messages", (AIMessageChunk(content=" 맑음"), meta))
                yield ("values", {"messages": [HumanMessage(content="서울 날씨"), AIMessage(content="서울은 맑음")]})

            async def ainvoke(self, payload):
                raise AssertionError("ainvoke not expected when streaming")

        return Agent()

    out = await run_agent_turn(_ctx(tokens), {"create_agent": create_agent})
    assert "messages" in modes[0] and "values" in modes[0]
    assert tokens == ["서울은", " 맑음"]
    assert out["text"] == "서울은 맑음"


def _transport(pieces, content):
    async def transport(req):
        if req.get("on_delta"):
            for p in pieces:
                req["on_delta"](p)
        return {"status": 200, "body": {"object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", "content": content}}]}}

    return transport


@pytest.mark.asyncio
async def test_real_create_agent_streams_gateway_deltas():
    tokens: list[str] = []
    out = await run_agent_turn(
        _ctx(tokens, llm_gateway_base_url=BASE, llm_transport=_transport(["서울은", " 지금", " 맑음"], "서울은 지금 맑음"))
    )
    assert tokens == ["서울은", " 지금", " 맑음"]
    assert out["text"] == "서울은 지금 맑음"


@pytest.mark.asyncio
async def test_plain_json_gateway_publishes_whole_answer_once():
    tokens: list[str] = []
    out = await run_agent_turn(_ctx(tokens, llm_gateway_base_url=BASE, llm_transport=_transport([], "한 번에")))
    assert tokens == ["한 번에"]
    assert out["text"] == "한 번에"
