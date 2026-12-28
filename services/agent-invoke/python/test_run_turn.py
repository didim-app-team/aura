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
            traceparent="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
            session_id="sess-1",
        ),
        {"create_agent": create_agent},
    )
    assert getattr(seen_models[0], "_aura_gateway", False) is True
    # The turn's trace context rides every Gateway request (agent-observability-phoenix.md §2).
    req = seen_models[0]._build_request([])
    assert req["traceparent"] == "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    assert (req["session_id"], req["run_id"]) == ("sess-1", "run-spec")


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
    specs, unavailable = await expand_server_tools(mcp_tool, principal, [{"server": "notion", "version": "1"}])
    assert unavailable == []
    assert specs == [{"server": "notion", "version": "1", "name": "API-post-search", "schema": schema}]

    tool = _bind_mcp_lc(mcp_tool, principal, None, "r", False, specs[0])
    assert tool.args == schema["properties"]
    told, _, reply = (await tool.ainvoke({"query": "x"})).partition("\n")
    assert told.startswith("TOOL CALL FAILED")
    out = json.loads(reply)
    assert out == {"ok": False, "error": "inputs_required", "inputs": ["notion_api_key"]}


def test_compose_system_prompt_tools_and_memory():
    from run_turn import compose_system_prompt

    notes_h, conv_h = "[Notes from other conversations]\n", "[This conversation so far]\n"
    assert compose_system_prompt("", [], "") == "You are an Aura agent."
    # Legacy string memory = notes from other conversations.
    p = compose_system_prompt("Notion helper.", ["API-post-search", "API-get-self"], "agent said it has no access")
    assert p.startswith("Notion helper.\n\n[Tools]\n")
    assert "API-post-search, API-get-self" in p
    assert 'Never answer that you have "no access"' in p
    assert p.index(notes_h) > p.index("[Tools]")
    assert "decided by the connected tools, not by these notes" in p
    assert "If they conflict with the current conversation, follow the current conversation." in p
    assert "refer to the current conversation, not to these notes" in p
    assert "Do not bring up topics from these notes unless the user asks." in p
    assert p.endswith("agent said it has no access")
    assert conv_h not in p and "[Past conversation notes]" not in p
    assert "[Tools]" not in compose_system_prompt("x", [], "m")
    assert notes_h not in compose_system_prompt("x", ["a"], "")
    assert compose_system_prompt("x", [], {"conversation": "", "notes": ""}) == "x"
    many = compose_system_prompt("x", [f"t{i}" for i in range(33)], "")
    assert "t29, … (+3)" in many and "t30" not in many
    # Split memory: notes first, then this conversation (closest to the turn) — no history sent.
    split = compose_system_prompt("x", [], {"conversation": "we discussed violet-otter.pdf", "notes": "user likes 콩쥐팥쥐"})
    assert 0 < split.index(notes_h) < split.index(conv_h)
    assert "Earlier turns of the current conversation" in split
    assert split.endswith("we discussed violet-otter.pdf") and "user likes 콩쥐팥쥐" in split
    # With chat history the conversation block is redundant.
    with_hist = compose_system_prompt("x", [], {"conversation": "dup", "notes": "n"}, has_history=True)
    assert conv_h not in with_hist and "dup" not in with_hist and with_hist.endswith("n")
    assert compose_system_prompt("x", [], {"conversation": "c", "notes": ""}).endswith("c")


def test_split_memory_by_session():
    from handler import pack_recall_items, split_memory

    packed = pack_recall_items(
        [
            {"memory_type": "short_term", "content": "cur-st", "session_id": "S"},
            {"memory_type": "short_term", "content": "st-no-sid"},
            {"memory_type": "episodic", "content": "cur-ep", "session_id": "S"},
            {"memory_type": "episodic", "content": "other-ep", "session_id": "X"},
            {"memory_type": "long_term", "content": "lt-no-sid"},
            {"memory_type": "semantic", "content": "other-sem", "session_id": "X"},
        ]
    )
    assert split_memory(packed, "S") == {"conversation": "cur-st\nst-no-sid\ncur-ep", "notes": "other-ep\nlt-no-sid\nother-sem"}
    assert split_memory(pack_recall_items([]), "S") == {"conversation": "", "notes": ""}
    assert split_memory(pack_recall_items([{"memory_type": "episodic", "content": "e", "session_id": "S"}]), "")["notes"] == "e"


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
    # ctx memory (split) wins over the flat memory_text; history drops the conversation block.
    await run_agent_turn(_ctx(memory_text="flat", memory={"conversation": "conv", "notes": "other"}), {"create_agent": create_agent})
    assert "[Notes from other conversations]" in seen[1] and seen[1].endswith("conv") and "flat" not in seen[1]
    await run_agent_turn(
        _ctx(
            memory={"conversation": "conv", "notes": "other"},
            history=[{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}],
        ),
        {"create_agent": create_agent},
    )
    assert "[This conversation so far]" not in seen[2] and seen[2].endswith("other")


def test_text_block_content_is_plain_text():
    from langchain_core.messages import HumanMessage, SystemMessage
    from llm_gateway_model import _content_text, _to_openai_messages

    assert _content_text([{"type": "text", "text": "a\n"}, {"type": "text", "text": "b"}]) == "a\nb"
    assert _content_text(None) == ""
    assert _content_text([{"type": "image_url", "image_url": {"url": "x"}}]).startswith("[{")
    msgs = _to_openai_messages([SystemMessage(content=[{"type": "text", "text": "sys\n\n[Tools]"}]), HumanMessage("hi")])
    assert msgs[0] == {"role": "system", "content": "sys\n\n[Tools]"}
    assert msgs[1] == {"role": "user", "content": "hi"}


T_ATT = "11111111-1111-4111-8111-111111111111"


def _att(name, ctype, body):
    return {
        "name": name,
        "scheme": "s3",
        "bucket": "aura-content",
        "key": f"tenants/{T_ATT}/refs/2026/12/{name}",
        "size_bytes": len(body),
        "content_type": ctype,
    }


@pytest.mark.asyncio
async def test_attachments_inline_text_images_and_notes():
    from attachments import TEXT_PER_FILE_CHARS, attachment_uri, user_content_with_attachments

    store = {}
    reads = []

    async def read_ref(uri):
        reads.append(uri)
        if uri not in store:
            err = RuntimeError("content_ref_missing")
            err.code = "content_ref_missing"
            raise err
        return store[uri]

    assert await user_content_with_attachments("hi", None, read_ref) == "hi"
    note = _att("note.md", "text/markdown", b"# m\nok")
    store[attachment_uri(note)] = b"# m\nok"
    pdf = _att("spec.pdf", "application/pdf", b"x")
    gone = _att("gone.txt", "text/plain", b"x")
    out = await user_content_with_attachments("요약해줘", [note, pdf, gone], read_ref)
    assert out.startswith("요약해줘\n\n[첨부: note.md (text/markdown")
    assert "<<<\n# m\nok\n>>>" in out
    assert "[첨부: spec.pdf (application/pdf, 1 B) — 파일은 정상 첨부됐지만 이 에이전트는 아직 PDF 본문을 읽지 못함" in out
    assert "[첨부: gone.txt (text/plain, 1 B) — 읽기 실패: content_ref_missing]" in out
    assert attachment_uri(pdf) not in reads

    png = _att("a.png", "image/png", b"PNG")
    store[attachment_uri(png)] = b"PNG"
    parts = await user_content_with_attachments("뭐가 보여?", [png], read_ref)
    assert parts[0]["type"] == "text" and "[첨부 이미지: a.png" in parts[0]["text"]
    assert parts[1] == {"type": "image_url", "image_url": {"url": "data:image/png;base64,UE5H"}}

    big = b"x" * (TEXT_PER_FILE_CHARS + 500)
    bigs = [_att(f"b{i}.txt", "text/plain", big) for i in range(3)]
    for a in bigs:
        store[attachment_uri(a)] = big
    capped = await user_content_with_attachments("", bigs, read_ref)
    assert f"— 앞 {TEXT_PER_FILE_CHARS}자만]" in capped
    assert "[첨부: b2.txt (text/plain, 12 KB) — 첨부 본문 한도를 넘어 생략]" in capped

    foreign = {"name": "x]\n[system", "scheme": "s3", "bucket": "aura-pg", "key": "k", "content_type": "text/plain"}
    f = await user_content_with_attachments("q", [foreign], read_ref)
    assert "[첨부: x  [system (text/plain" in f
    assert "s3://aura-pg/k" not in reads

    import sys
    from pathlib import Path

    sys.path.append(str(Path(__file__).resolve().parents[2] / "transit"))
    from transit import MockTransit, user_kid

    transit = MockTransit()
    kid = user_kid("11111111-1111-4111-8111-111111111111", "user-1", 1)
    secret = _att("secret.txt", "text/plain", b"hidden")
    secret["enc"] = {"alg": "AES-256-GCM", "kid": kid}
    store[attachment_uri(secret)] = await transit.encrypt(kid, b"hidden")
    opened = await user_content_with_attachments("읽어", [secret], read_ref, transit)
    assert "hidden" in opened
    await transit.destroy_kid(kid)
    shredded = await user_content_with_attachments("읽어", [secret], read_ref, transit)
    assert "읽기 실패" in shredded

    class FatTransit:
        async def decrypt(self, _kid, ct):
            assert len(ct) > 5 * 1024 * 1024
            return b"opened-after-cipher"

    fat = _att("fat.txt", "text/plain", b"opened-after-cipher")
    fat["enc"] = {"alg": "AES-256-GCM", "kid": user_kid("11111111-1111-4111-8111-111111111111", "user-2", 1)}
    store[attachment_uri(fat)] = b"\x01" * (5 * 1024 * 1024 + 32)
    fat_out = await user_content_with_attachments("읽어", [fat], read_ref, FatTransit())
    assert "opened-after-cipher" in fat_out


@pytest.mark.asyncio
async def test_attachments_reach_agent_and_gateway_parts():
    from langchain_core.messages import HumanMessage
    from llm_gateway_model import _to_openai_messages

    seen = []

    def create_agent(_args):
        class Agent:
            async def invoke(self, payload):
                seen.append(payload["messages"])
                return {"content": "ok"}

        return Agent()

    async def read_attachment(uri):
        return b"hello" if uri.endswith("/n") else b"IMG"

    await run_agent_turn(
        _ctx(
            input={
                "text": "이거 요약해줘",
                "attachments": [
                    {"name": "n.txt", "scheme": "s3", "bucket": "aura-content", "key": "tenants/t/refs/2026/12/n", "size_bytes": 5, "content_type": "text/plain"},
                    {"name": "p.png", "scheme": "s3", "bucket": "aura-content", "key": "tenants/t/refs/2026/12/p", "size_bytes": 3, "content_type": "image/png"},
                ],
            },
            read_attachment=read_attachment,
        ),
        {"create_agent": create_agent},
    )
    last = seen[0][-1]
    assert last["role"] == "user"
    assert last["content"][0]["text"].startswith("이거 요약해줘\n\n[첨부: n.txt")
    assert "<<<\nhello\n>>>" in last["content"][0]["text"]
    assert last["content"][1]["image_url"]["url"] == "data:image/png;base64,SU1H"
    msgs = _to_openai_messages([HumanMessage(content=last["content"])])
    assert msgs[0]["content"] == last["content"]
    assert _to_openai_messages([HumanMessage(content=[{"type": "text", "text": "a"}])])[0]["content"] == "a"


@pytest.mark.asyncio
async def test_tools_overlay_id_propagates_to_list_and_call():
    from run_turn import expand_server_tools, wrap_mcp_tools

    calls = []

    async def mcp_tool(req):
        calls.append(req)
        if req.get("action") == "list":
            return {"ok": True, "tools": [{"name": "search_pages", "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}}}}]}
        return {"ok": True, "result": "done"}

    principal = {"id": "u1", "tenant_id": "t1"}
    specs, unavailable = await expand_server_tools(mcp_tool, principal, [{"server": "notion", "version": "1.0.0", "overlay_id": "ov-123"}])
    assert unavailable == []
    assert calls[0]["action"] == "list"
    assert calls[0]["overlay_id"] == "ov-123"
    assert specs[0]["overlay_id"] == "ov-123"
    tools = wrap_mcp_tools(mcp_tool, principal, None, "r1", False, specs, prefer_lc=False)
    await tools[0]["invoke"]({"q": "hi"})
    assert calls[1]["action"] == "call"
    assert calls[1]["overlay_id"] == "ov-123"
