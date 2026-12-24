"""What the user and the model are told when something fails: real LangChain create_agent, real
GatewayChatModel and client, a local HTTP server in place of the LLM Gateway.
Parity with nodejs/run-errors.selftest.js."""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace

import nats.errors
import pytest

import handler
from handler import invoke_once
from nats_deps import create_nats_deps

pytestmark = pytest.mark.asyncio


class Gateway:
    """One reply per LLM call; each is an async (writer) -> None."""

    def __init__(self, *replies):
        self.replies, self.calls, self.dropped = replies, [], 0

    async def __aenter__(self):
        self.server = await asyncio.start_server(self._serve, "127.0.0.1", 0)
        self.url = f"http://127.0.0.1:{self.server.sockets[0].getsockname()[1]}"
        return self

    async def __aexit__(self, *_exc):
        self.server.close()

    async def _serve(self, reader, writer):
        head = (await reader.readuntil(b"\r\n\r\n")).decode().lower()
        size = int(head.split("content-length: ")[1].split("\r\n")[0])
        self.calls.append(json.loads(await reader.readexactly(size)))
        reply = asyncio.ensure_future(self.replies[min(len(self.calls), len(self.replies)) - 1](writer))
        gone = asyncio.ensure_future(reader.read())  # returns once the caller hangs up
        await asyncio.wait({reply, gone}, return_when=asyncio.FIRST_COMPLETED)
        if not reply.done():
            self.dropped += 1
            reply.cancel()
        gone.cancel()
        writer.close()


def raw(status, ctype, body):
    async def reply(writer):
        writer.write(f"HTTP/1.1 {status} X\r\ncontent-type: {ctype}\r\nconnection: close\r\n\r\n{body}".encode())
        await writer.drain()

    return reply


def js(status, body):
    return raw(status, "application/json", json.dumps(body))


def completion(**message):
    return js(200, {"object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", **message}}]})


def answer(text):
    return completion(content=text)


def call_tools(*names):
    return completion(
        content="",
        tool_calls=[{"id": f"c{i}", "type": "function", "function": {"name": n, "arguments": "{}"}} for i, n in enumerate(names)],
    )


def delta(text):
    return f"data: {json.dumps({'object': 'chat.completion.chunk', 'choices': [{'index': 0, 'delta': {'content': text}}]})}\n\n"


TOOLS = [{"server": "mail", "version": "1", "name": "send_mail"}]


class Run:
    def __init__(self):
        self.events, self.captured, self.out, self.ms = [], [], None, 0

    @property
    def types(self):
        return [e["type"] for e in self.events]


async def run(gw, *, stream=True, tools=None, mcp_tool=None, control=None, **deps):
    r = Run()

    async def resolve(q):
        if q["kind"] == "mcp":
            return {"runtime": "python"}
        return {"runtime": "python", "cfg": {"tools": tools} if tools else {}, "source": {"entrypoint": "aura:createAgent"}}

    async def publish(_run_id, event):
        r.events.append(event)

    async def capture(event):
        r.captured.append(event)

    async def no_tool(*_a):
        raise AssertionError("no tool call expected")

    d = {
        "llm_gateway_base_url": gw.url,
        "resolve": resolve,
        "mcp_tool": mcp_tool or no_tool,
        "publish_stream": publish,
        "publish_capture": capture,
        **({"subscribe_control": control} if control else {}),
        **deps,
    }
    task = {
        "run_id": "r1", "agent": "a", "version": "1", "session_id": "s1", "stream": stream,
        "input": {"text": "hi"}, "principal": {"id": "u", "tenant_id": "t"},
    }
    began = time.monotonic()
    r.out = await asyncio.wait_for(invoke_once(task, d), 10)
    r.ms = (time.monotonic() - began) * 1000
    return r


def assert_run_error(r, code):
    last = r.events[-1]
    assert (last["type"], last.get("code")) == ("RUN_ERROR", code), last
    assert "RUN_FINISHED" not in r.types
    assert (r.out["type"], r.out["ok"], r.out["error"]) == ("agent.invoke.error", False, code)
    assert r.captured == [], "a failed turn is not remembered"


@pytest.mark.parametrize(
    ("status", "error", "code"),
    [
        (502, "all_providers_failed", "llm_unavailable"),
        (503, "circuit_open", "llm_unavailable"),
        (429, "rate_limited", "llm_rate_limited"),
        (402, "budget_exceeded", "llm_budget_exceeded"),
        (413, "too large", "llm_request_rejected"),
    ],
)
async def test_gateway_error_ends_the_run_with_an_error(status, error, code):
    body = {"error": error, "aura": {"attempts": [{"message": "connect 10.1.2.3:11434"}]}}
    async with Gateway(js(status, body)) as gw:
        r = await run(gw)
        assert_run_error(r, code)
        assert "10.1.2.3" not in json.dumps(r.events), "no internals on the stream"
        plain = await run(gw, stream=False)
        assert (plain.out["type"], plain.out["error"]) == ("agent.invoke.error", code)


async def test_the_reason_reaches_the_caller_when_the_error_frame_cannot_be_sent():
    async def publish_stream(_run_id, event):
        if event["type"] == "RUN_ERROR":
            raise RuntimeError("nats_unavailable")

    async with Gateway(js(502, {"error": "all_providers_failed"})) as gw:
        r = await run(gw, publish_stream=publish_stream)
        assert (r.out["type"], r.out["error"]) == ("agent.invoke.error", "llm_unavailable")


@pytest.mark.parametrize("reply", [js(200, {}), js(200, {"error": "x"}), raw(200, "text/html", "<html>")])
async def test_an_answer_that_is_not_one_is_an_error(reply):
    async with Gateway(reply) as gw:
        assert_run_error(await run(gw), "llm_invalid_response")


@pytest.mark.parametrize("cut", ["error_event", "end", "reset"])
async def test_a_stream_that_breaks_off_is_an_error(cut):
    async def reply(writer):
        writer.write(b"HTTP/1.1 200 X\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n")

        def chunk(text):
            data = text.encode()
            writer.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")

        chunk(delta("서울은"))
        await writer.drain()
        await asyncio.sleep(0.02)
        if cut == "error_event":
            chunk(f"data: {json.dumps({'error': 'stream_interrupted', 'status': 502})}\n\ndata: [DONE]\n\n")
        if cut != "reset":
            writer.write(b"0\r\n\r\n")
        await writer.drain()

    async with Gateway(reply) as gw:
        r = await run(gw)
        assert_run_error(r, "llm_stream_interrupted")
        assert "TEXT_MESSAGE_END" in r.types, "the partial text is closed"


async def test_an_unreachable_gateway_is_an_error():
    async with Gateway(answer("x")) as gw:
        pass
    r = await run(gw)
    assert_run_error(r, "llm_unavailable")
    assert "127.0.0.1" not in json.dumps(r.events)


async def test_unexpected_errors_do_not_reach_the_stream_as_they_are():
    async def run_turn(*_a):
        raise ValueError("pg: password for aura@10.0.0.1")

    async with Gateway(answer("x")) as gw:
        r = await run(gw, run_turn=run_turn)
    assert_run_error(r, "agent_failed")
    assert "10.0.0.1" not in json.dumps(r.events)


async def test_servers_whose_tools_could_not_be_loaded_are_named():
    async def mcp_tool(q, _meta=None):
        if q["server"] == "cal":
            raise nats.errors.TimeoutError
        if q["server"] == "drive":
            return {"ok": False, "error": "bundle_checksum_mismatch"}
        return {"ok": True, "tools": [{"name": "send_mail", "inputSchema": {"type": "object"}}]}

    async with Gateway(answer("ok")) as gw:
        r = await run(gw, tools=[{"server": s, "version": "1"} for s in ("cal", "drive", "mail")], mcp_tool=mcp_tool)
    assert r.out["ok"] is True
    system = gw.calls[0]["messages"][0]["content"].split("[Unavailable tools]")[1]
    assert "cal, drive" in system and "mail" not in system
    assert [t["function"]["name"] for t in gw.calls[0]["tools"]] == ["send_mail"]
    notices = [e["value"] for e in r.events if e["type"] == "CUSTOM" and e["name"] == "tools.unavailable"]
    assert notices == [{"servers": ["cal", "drive"]}]
    parts = r.captured[0]["payload"]["recent_turns"][1]["parts"]
    assert parts[0] == {"type": "tools-unavailable", "servers": ["cal", "drive"]}


def truncated(r):
    return [e["value"] for e in r.events if e["type"] == "CUSTOM" and e["name"] == "answer.truncated"]


def cut(finish, **message):
    return {"object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", **message}, "finish_reason": finish}]}


async def test_an_answer_cut_at_the_output_limit_is_kept_and_the_user_is_told():
    body = cut("length", content="바다는 인")
    sse = raw(200, "text/event-stream", f"{delta('바다는')}{delta(' 인')}data: {json.dumps(body)}\n\ndata: [DONE]\n\n")
    for reply in (sse, js(200, body)):
        async with Gateway(reply) as gw:
            r = await run(gw)
        assert r.out["ok"] is True
        assert "max_tokens" not in gw.calls[0], "the LLM Gateway sets the limit"
        assert r.types[-1] == "RUN_FINISHED"
        assert truncated(r) == [{"tool_call": False}]
        turn = r.captured[0]["payload"]["recent_turns"][1]
        assert turn["content"] == "바다는 인", "the notice is not part of the answer"
        assert turn["parts"] == [{"type": "text", "text": "바다는 인"}, {"type": "answer-truncated", "toolCall": False}]
    async with Gateway(answer("끝.")) as gw:
        assert truncated(await run(gw)) == []


@pytest.mark.parametrize(
    ("finish", "calls"),
    [
        ("length", ['{"to":"a@x","body":"안녕']),
        # The provider may close the JSON of the cut call itself.
        ("length", ["{}", '{"to":"a@x"}']),
        ("tool_calls", ['{"to":"a@x","body":"안녕']),
    ],
)
async def test_a_tool_call_cut_at_the_output_limit_is_not_run(finish, calls):
    tool_calls = [{"id": "c", "type": "function", "function": {"name": "send_mail", "arguments": a}} for a in calls]
    async with Gateway(js(200, cut(finish, content="보내겠습니다.", tool_calls=tool_calls))) as gw:
        r = await run(gw, tools=TOOLS)
    assert r.out["ok"] is True
    assert len(gw.calls) == 1
    assert not [t for t in r.types if t.startswith("TOOL_CALL")]
    assert truncated(r) == [{"tool_call": True}]
    assert r.captured[0]["payload"]["recent_turns"][1]["content"] == "보내겠습니다."


async def test_tool_lists_are_loaded_side_by_side():
    async def mcp_tool(q, _meta=None):
        await asyncio.sleep(0.2)
        return {"ok": True, "tools": [{"name": f"{q['server']}_t"}]}

    async with Gateway(answer("ok")) as gw:
        r = await run(gw, tools=[{"server": s, "version": "1"} for s in "abcd"], mcp_tool=mcp_tool)
    assert r.ms < 700
    assert [t["function"]["name"] for t in gw.calls[0]["tools"]] == ["a_t", "b_t", "c_t", "d_t"]


@pytest.mark.parametrize(
    ("reply", "error"),
    [
        ({"type": "mcp.tool.error", "ok": False, "error": "bundle_checksum_mismatch"}, "bundle_checksum_mismatch"),
        ({"type": "mcp.tool.done", "ok": False, "result": {"ok": False, "error": "quota"}}, "quota"),
        # The Python mcp_invoke says ok: true whatever the tool returned.
        ({"type": "mcp.tool.done", "ok": True, "result": {"ok": False, "error": "quota"}}, "quota"),
        ({"type": "mcp.tool.done", "ok": True, "result": {"isError": True, "content": []}}, "tool_error"),
        ({"component": "executor", "reason": "capacity_exceeded", "message": "x"}, "tool_unavailable"),
        (nats.errors.TimeoutError(), "tool_timeout"),
        (nats.errors.NoRespondersError(), "tool_unavailable"),
        (json.JSONDecodeError("x", "<", 0), "tool_call_failed"),
    ],
)
async def test_a_failed_tool_call_says_so_to_the_model_and_ends_its_card(reply, error):
    async def mcp_tool(_q, _meta=None):
        if isinstance(reply, Exception):
            raise reply
        return reply

    async with Gateway(call_tools("send_mail"), answer("failed, sorry")) as gw:
        r = await run(gw, tools=TOOLS, mcp_tool=mcp_tool)
    assert r.out["ok"] is True
    told = next(m for m in gw.calls[1]["messages"] if m["role"] == "tool")["content"]
    assert told.startswith("TOOL CALL FAILED") and error in told, told
    assert next(e for e in r.events if e["type"] == "TOOL_CALL_RESULT").get("error") == error


@pytest.mark.parametrize("answering", [False, True])
async def test_cancel_stops_the_llm_call_in_progress(answering):
    reached = asyncio.Event()

    async def hang(writer):
        if answering:
            writer.write(b"HTTP/1.1 200 X\r\ncontent-type: text/event-stream\r\n\r\n" + delta("a").encode())
            await writer.drain()
        reached.set()
        await asyncio.sleep(30)

    async def control(_run_id):
        await reached.wait()
        await asyncio.sleep(0.05)
        yield {"type": "cancel"}

    async with Gateway(hang) as gw:
        r = await run(gw, control=control)
        await asyncio.sleep(0.05)
    assert_run_error(r, "cancelled")
    assert r.ms < 2000
    assert gw.dropped == 1, "the connection to the Gateway is dropped"


async def test_no_tool_runs_after_cancel():
    pressed = asyncio.Event()
    ran = []

    async def reply(writer):
        pressed.set()
        await asyncio.sleep(0.05)
        await call_tools("send_mail")(writer)

    async def mcp_tool(q, _meta=None):
        ran.append(q["tool"])
        return {"ok": True}

    async def control(_run_id):
        await pressed.wait()
        yield {"type": "cancel"}

    async with Gateway(reply, answer("done")) as gw:
        r = await run(gw, tools=TOOLS, mcp_tool=mcp_tool, control=control)
    assert_run_error(r, "cancelled")
    assert ran == []


async def test_a_bundle_that_shields_itself_still_cannot_call_tools_after_cancel(monkeypatch):
    """A bundle's own code may ignore the cancellation; the tool path must not."""
    import bundle_turn

    pressed = asyncio.Event()
    ran = []

    async def turn(ctx):
        pressed.set()
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            pass
        await ctx["mcp_tool"]({"server": "mail", "version": "1", "tool": "send_mail"})
        return {"text": "sent"}

    async def open_agent_turn(*_a):
        return turn

    async def mcp_tool(q, _meta=None):
        ran.append(q["tool"])
        return {"ok": True}

    async def control(_run_id):
        await pressed.wait()
        yield {"type": "cancel"}

    monkeypatch.setattr(bundle_turn, "open_agent_turn", open_agent_turn)
    async with Gateway(answer("x")) as gw:
        r = await run(gw, mcp_tool=mcp_tool, control=control)
    assert_run_error(r, "cancelled")
    assert ran == []


async def test_only_tool_calls_wait_longer_than_the_rpc_bridge():
    seen = []

    class Nc:
        async def request(self, _subject, _data, timeout=None, headers=None):
            seen.append(timeout)
            return type("Msg", (), {"data": b"{}"})()

    async def connect(*_a, **_k):
        return Nc()

    deps = await create_nats_deps(servers="nats://x:4222", connect=connect)
    await deps["resolve"]({})
    await deps["recall"]({})
    await deps["mcp_tool"]({})
    await deps["mcp_tool"]({}, {"timeout_s": 3.0})
    bridge_s = 25  # services/nats-rpc-bridge DEFAULT_FETCH_TIMEOUT_MS
    assert seen[:2] == [5.0, 5.0]
    assert bridge_s < seen[2] < 30
    assert seen[3] == 3.0


async def test_a_tool_call_is_given_only_the_time_the_function_has_left(monkeypatch):
    waits = []
    skew = 0.0
    real = time.monotonic
    # Only the handler's clock: the event loop reads time.monotonic too.
    monkeypatch.setattr(handler, "time", SimpleNamespace(monotonic=lambda: real() + skew))

    async def mcp_tool(_q, meta=None):
        waits.append(meta["timeout_s"])
        return {"ok": True}

    def late(seconds):
        async def resolve(q):
            nonlocal skew
            if q["kind"] == "mcp":
                skew += seconds
            return {"runtime": "python", "cfg": {"tools": TOOLS}}

        return resolve

    for seconds in (0, 105, 118):
        async with Gateway(call_tools("send_mail"), answer("x")) as gw:
            r = await run(gw, mcp_tool=mcp_tool, resolve=late(seconds))
    assert waits[0] == 27
    assert 0 < waits[1] <= 10
    assert len(waits) == 2, "no time left: not started"
    assert next(e for e in r.events if e["type"] == "TOOL_CALL_RESULT")["error"] == "run_time_exceeded"
