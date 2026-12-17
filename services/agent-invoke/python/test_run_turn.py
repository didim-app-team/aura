"""pytest — create_agent cfg parity (shared testdata/agent_specs.json)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from run_turn import HISTORY_MAX_CHARS, HISTORY_MAX_MESSAGES, history_messages, run_agent_turn

FIX = Path(__file__).resolve().parents[1] / "testdata" / "agent_specs.json"


def _specs():
    return json.loads(FIX.read_text())


def _ctx(**extra):
    base = {
        "run_id": "run-spec",
        "stream": False,
        "input": {"text": "ping"},
        "principal": {"id": "u", "tenant_id": "t"},
        "memory_text": "",
    }
    base.update(extra)
    return base


@pytest.mark.asyncio
async def test_two_cfgs_prompt_and_tools():
    specs = _specs()
    seen = []

    def create_agent(args):
        seen.append(args)

        class Agent:
            async def invoke(self, _payload):
                return {"content": args["system_prompt"]}

        return Agent()

    support = await run_agent_turn(
        _ctx(cfg=specs["support"], agent="support"),
        {"create_agent": create_agent},
    )
    research = await run_agent_turn(
        _ctx(cfg=specs["researcher"], agent="researcher"),
        {"create_agent": create_agent},
    )
    assert support["text"].startswith("You are support.")
    assert research["text"].startswith("You are research.")
    assert [t["name"] for t in seen[0]["tools"]] == ["search", "subagent_researcher"]
    assert [t["name"] for t in seen[1]["tools"]] == ["fetch", "subagent_support"]


@pytest.mark.asyncio
async def test_allowlist_blocks_unknown_tool():
    specs = _specs()
    calls = []

    async def mcp_tool(req):
        calls.append(req)
        return {"ok": True}

    def create_agent(_args):
        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    await run_agent_turn(
        _ctx(
            cfg=specs["support"],
            agent="support",
            mcp_tool=mcp_tool,
            input={"text": "x", "tool": {"name": "fetch", "server": "web", "version": "1.0.0"}},
        ),
        {"create_agent": create_agent},
    )
    assert calls == []
    await run_agent_turn(
        _ctx(
            cfg=specs["support"],
            agent="support",
            mcp_tool=mcp_tool,
            input={"text": "x", "tool": {"name": "search", "server": "docs", "version": "1.0.0"}},
        ),
        {"create_agent": create_agent},
    )
    assert calls[0]["tool"] == "search"
    assert calls[0]["server"] == "docs"


@pytest.mark.asyncio
async def test_sub_agent_reenter_and_depth_cap():
    specs = _specs()
    nested = []
    resolves = []

    def create_agent(args):
        nested.append(args)

        class Agent:
            async def invoke(self, _payload):
                if len(nested) == 1:
                    sub = next(t for t in args["tools"] if t["name"] == "subagent_researcher")
                    return await sub["invoke"]({"text": "look up"})
                return {"content": "child-out"}

        return Agent()

    frames = []

    async def publish(_run_id, frame):
        frames.append(frame)

    async def resolve(req):
        resolves.append(req)
        return {"type": "control.resolve.done", "cfg": specs["researcher"]}

    out = await run_agent_turn(
        _ctx(
            cfg=specs["support"],
            agent="support",
            version="1.0.0",
            stream=True,
            publish_stream=publish,
            resolve=resolve,
        ),
        {"create_agent": create_agent},
    )
    assert out["text"] == "child-out"
    assert resolves[0]["name"] == "researcher"
    assert resolves[0]["version"] == "1.0.0"
    assert nested[1]["system_prompt"].startswith("You are research.")
    assert [t["name"] for t in nested[1]["tools"]] == ["fetch"]
    assert any(f.get("type") == "token" and f.get("agent") == "researcher" for f in frames)


@pytest.mark.asyncio
async def test_aura_auto_route_pin_redelivery():
    from llm_gateway_model import create_gateway_chat_model

    calls = []

    async def transport(req):
        calls.append(req)
        return {
            "status": 200,
            "body": {
                "choices": [{"message": {"content": "routed"}}],
                "aura": {
                    "route": {
                        "tier": "complex",
                        "reason": "pin",
                        "model_selected": "m",
                        "pin": None,
                    }
                },
            },
        }

    with pytest.raises(Exception, match="provider_direct_forbidden"):
        create_gateway_chat_model(
            base_url="https://api.openai.com/v1",
            tenant_id="t1",
        )

    model = create_gateway_chat_model(
        base_url="http://aura-llm-gateway.aura.svc.cluster.local:8080",
        tenant_id="tenant-a",
        model="aura-auto",
        transport=transport,
    )
    # Sync invoke (create_agent path) + async ainvoke both work.
    model.invoke([{"role": "user", "content": "hi"}])
    assert "x-aura-route-pin" not in calls[0]["headers"]
    assert model.get_route_pin() == "complex"
    await model.ainvoke([{"role": "user", "content": "again"}])
    assert calls[1]["headers"]["x-aura-route-pin"] == "complex"

    # Sync _generate must surface tool_calls for create_agent tool loop.
    from langchain_core.messages import HumanMessage
    from langchain_core.tools import tool as lc_tool

    async def tool_transport(req):
        assert req["body"].get("tools")
        return {
            "status": 200,
            "body": {
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "call_1",
                                    "type": "function",
                                    "function": {
                                        "name": "weather",
                                        "arguments": '{"latitude":37.57,"longitude":126.98}',
                                    },
                                }
                            ],
                        },
                        "finish_reason": "tool_calls",
                    }
                ]
            },
        }

    @lc_tool
    def weather(latitude: float, longitude: float) -> str:
        """Get weather by coordinates."""
        return "ok"

    tool_model = create_gateway_chat_model(
        base_url="http://aura-llm-gateway.aura.svc.cluster.local:8080",
        tenant_id="tenant-a",
        transport=tool_transport,
    ).bind_tools([weather])
    gen = tool_model._generate([HumanMessage(content="weather?")])
    assert gen.generations[0].message.tool_calls
    assert gen.generations[0].message.tool_calls[0]["name"] == "weather"

    seen_models = []

    def create_agent(args):
        seen_models.append(args["model"])

        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    await run_agent_turn(
        _ctx(
            cfg={"model": "aura-auto", "tools": [], "system_prompt": "x"},
            llm_gateway_base_url="http://aura-llm-gateway.aura.svc.cluster.local:8080",
            llm_transport=transport,
        ),
        {"create_agent": create_agent},
    )
    assert getattr(seen_models[0], "_aura_gateway", False) is True


@pytest.mark.asyncio
async def test_depth_and_cycle_rejected():
    with pytest.raises(RuntimeError, match="agent_depth_exceeded"):
        await run_agent_turn(
            _ctx(depth=3, agent="leaf", version="1.0.0", cfg={"tools": []}),
            {"create_agent": lambda args: args},
        )
    with pytest.raises(RuntimeError, match="agent_cycle"):
        await run_agent_turn(
            _ctx(
                agent="support",
                version="1.0.0",
                agent_stack=["support@1.0.0"],
                cfg={
                    "system_prompt": "loop",
                    "tools": [],
                    "sub_agents": [{"name": "support", "version": "1.0.0", "description": "self"}],
                },
            ),
            {"create_agent": lambda args: args},
        )


def test_history_messages_normalizes_and_drops_current_input():
    raw = [
        {"role": "system", "content": "ignored"},
        {"role": "user", "content": "오늘 날씨"},
        {"role": "assistant", "content": [{"type": "text", "text": "지역을 "}, {"type": "text", "text": "알려주세요"}]},
        {"role": "tool", "content": "ignored"},
        {"role": "assistant", "content": ""},
        {"role": "user", "content": "서울"},
    ]
    assert history_messages(raw, "서울") == [
        {"role": "user", "content": "오늘 날씨"},
        {"role": "assistant", "content": "지역을 알려주세요"},
    ]
    assert history_messages(None, "x") == []
    assert history_messages("bad", "x") == []


def test_history_messages_caps_count_and_chars():
    raw = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}"} for i in range(40)]
    out = history_messages(raw, "now")
    assert len(out) == HISTORY_MAX_MESSAGES
    assert out[-1]["content"] == "m39", "keeps the most recent"
    big = [{"role": "user", "content": "x" * 5000} for _ in range(5)]
    out = history_messages(big, "now")
    assert sum(len(m["content"]) for m in out) <= HISTORY_MAX_CHARS
    assert all(len(m["content"]) <= 2000 for m in out)


@pytest.mark.asyncio
async def test_history_precedes_current_input_in_llm_messages():
    payloads = []

    def create_agent(_args):
        class Agent:
            async def invoke(self, payload):
                payloads.append(payload)
                return {"content": "서울 날씨는 맑아요"}

        return Agent()

    history = [
        {"role": "user", "content": "오늘 날씨"},
        {"role": "assistant", "content": "지역을 알려주세요"},
    ]
    out = await run_agent_turn(
        _ctx(input={"text": "서울"}, history=history, cfg={}),
        {"create_agent": create_agent},
    )
    assert out["text"] == "서울 날씨는 맑아요"
    assert payloads[0]["messages"] == history + [{"role": "user", "content": "서울"}]


@pytest.mark.asyncio
async def test_server_level_tools_expand_via_list():
    calls = []
    seen = []

    async def mcp_tool(req):
        calls.append(req)
        if req.get("action") == "list" and req.get("server") == "weather":
            return {
                "ok": True,
                "action": "list",
                "tools": [{"name": "weather", "description": "forecast"}, {"name": "alerts"}],
            }
        if req.get("action") == "list":
            return {"ok": False, "error": "down"}
        return {"ok": True}

    def create_agent(args):
        seen.append(args)

        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    await run_agent_turn(
        _ctx(
            cfg={
                "tools": [
                    {"server": "weather", "version": "1"},
                    {"server": "docs", "version": "1.0.0", "name": "search"},
                    {"server": "broken", "version": "1"},
                ]
            },
            mcp_tool=mcp_tool,
        ),
        {"create_agent": create_agent},
    )
    assert [c["server"] for c in calls if c.get("action") == "list"] == ["weather", "broken"]
    assert calls[0]["principal"]["tenant_id"] == "t"
    assert [t["name"] for t in seen[0]["tools"]] == ["weather", "alerts", "search"]


@pytest.mark.asyncio
async def test_temperature_reaches_gateway_request():
    from llm_gateway_model import create_gateway_chat_model

    calls = []

    async def transport(req):
        calls.append(req)
        return {"status": 200, "body": {"choices": [{"message": {"content": "x"}}]}}

    model = create_gateway_chat_model(
        base_url="http://aura-llm-gateway.aura.svc.cluster.local:8080",
        tenant_id="t",
        temperature=0.2,
        transport=transport,
    )
    await model.bind_tools([]).ainvoke([{"role": "user", "content": "hi"}])
    body = calls[0]["body"]
    if isinstance(body, str):
        body = json.loads(body)
    assert body["temperature"] == 0.2


def test_mcp_reply_unwraps_envelope():
    from run_turn import mcp_reply

    tools = [{"name": "API-post-search", "inputSchema": {"type": "object"}}]
    assert mcp_reply({"id": "m", "type": "mcp.invoke.done", "payload": {"action": "list", "tools": tools}}) == {
        "action": "list",
        "tools": tools,
    }
    assert mcp_reply({"type": "mcp.invoke.error", "error": "inputs_required", "inputs": ["notion_api_key"]}) == {
        "ok": False,
        "error": "inputs_required",
        "inputs": ["notion_api_key"],
    }
    assert mcp_reply({"type": "mcp.invoke.error", "ok": False, "error": "x"}) == {"ok": False, "error": "x"}
    assert mcp_reply({"ok": True, "tools": tools}) == {"ok": True, "tools": tools}
    assert mcp_reply("text") == "text"


@pytest.mark.asyncio
async def test_server_level_envelope_list_and_input_schema():
    from run_turn import _bind_mcp_lc, expand_server_tools, mcp_reply

    schema = {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}

    async def mcp_tool(req):
        if req.get("action") == "list":
            return mcp_reply(
                {
                    "type": "mcp.invoke.done",
                    "payload": {"action": "list", "tools": [{"name": "API-post-search", "inputSchema": schema}]},
                }
            )
        return mcp_reply({"type": "mcp.invoke.error", "error": "inputs_required", "inputs": ["notion_api_key"]})

    principal = {"id": "p", "tenant_id": "t"}
    specs = await expand_server_tools(mcp_tool, principal, [{"server": "notion", "version": "1"}])
    assert specs == [{"server": "notion", "version": "1", "name": "API-post-search", "schema": schema}]

    tool = _bind_mcp_lc(mcp_tool, principal, None, "r", False, specs[0])
    assert tool.args == schema["properties"]
    out = json.loads(await tool.ainvoke({"query": "x"}))
    assert out == {"ok": False, "error": "inputs_required", "inputs": ["notion_api_key"]}


def test_compose_system_prompt_tools_and_memory():
    from run_turn import compose_system_prompt

    assert compose_system_prompt("", [], "") == "You are an Aura agent."
    p = compose_system_prompt("Notion helper.", ["API-post-search", "API-get-self"], "agent said it has no access")
    assert p.startswith("Notion helper.\n\n[Tools]\n")
    assert "API-post-search, API-get-self" in p
    assert 'Never answer that you have "no access"' in p
    assert p.index("[Past conversation notes]\n") > p.index("[Tools]")
    assert "decided by the connected tools, not by these notes" in p
    assert p.endswith("agent said it has no access")
    assert "[Tools]" not in compose_system_prompt("x", [], "m")
    assert "[Past conversation notes]" not in compose_system_prompt("x", ["a"], "")
    many = compose_system_prompt("x", [f"t{i}" for i in range(33)], "")
    assert "t29, … (+3)" in many and "t30" not in many


@pytest.mark.asyncio
async def test_bound_tools_and_memory_reach_system_prompt():
    seen = []

    def create_agent(args):
        seen.append(args["system_prompt"])

        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    async def mcp_tool(_req):
        return {"ok": True}

    await run_agent_turn(
        _ctx(
            cfg={"system_prompt": "Notion helper.", "tools": [{"server": "notion", "version": "1", "name": "API-post-search"}]},
            memory_text="old note",
            mcp_tool=mcp_tool,
        ),
        {"create_agent": create_agent},
    )
    assert "connected to these tools: API-post-search." in seen[0]
    assert seen[0].endswith("old note")


def test_text_block_content_is_plain_text():
    from langchain_core.messages import HumanMessage, SystemMessage
    from llm_gateway_model import _content_text, _to_openai_messages

    assert _content_text([{"type": "text", "text": "a\n"}, {"type": "text", "text": "b"}]) == "a\nb"
    assert _content_text(None) == ""
    assert _content_text([{"type": "image_url", "image_url": {"url": "x"}}]).startswith("[{")
    msgs = _to_openai_messages([SystemMessage(content=[{"type": "text", "text": "sys\n\n[Tools]"}]), HumanMessage("hi")])
    assert msgs[0] == {"role": "system", "content": "sys\n\n[Tools]"}
    assert msgs[1] == {"role": "user", "content": "hi"}
