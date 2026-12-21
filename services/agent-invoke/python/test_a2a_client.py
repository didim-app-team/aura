"""pytest — A2A v1.0 client parity with nodejs/a2a-client.selftest.js (agent-a2a.md)."""

from __future__ import annotations

import json

import pytest

from a2a_client import A2A_ENTRYPOINT, a2a_run_turn, build_a2a_request, is_a2a_entrypoint
from handler import invoke_once
from run_turn import run_agent_turn

ENDPOINT = "https://remote.example.com/a2a"


def sse(events: list[dict]) -> str:
    return "".join(f"data: {json.dumps({'jsonrpc': '2.0', 'id': 'x', 'result': r})}\n\n" for r in events)


class FakeTransport:
    """One scripted response per call: (status, content_type, chunks)."""

    def __init__(self, responses: list[dict]):
        self.responses = responses
        self.calls: list[dict] = []

    async def __call__(self, url, headers, body):
        self.calls.append({"url": url, "headers": headers, "body": json.loads(body)})
        r = self.responses[len(self.calls) - 1] if len(self.calls) <= len(self.responses) else {"json": {}}
        text = r["sse"] if "sse" in r else json.dumps(r["json"])
        chunks = r.get("chunks") or [text]

        async def gen():
            for c in chunks:
                yield c.encode("utf-8")

        ctype = "text/event-stream" if "sse" in r else "application/json"
        return r.get("status", 200), ctype, gen()


def ctx(**extra):
    frames: list[dict] = []

    async def publish(_run_id, frame):
        frames.append(frame)

    base = {
        "run_id": "run-a2a",
        "agent": "remote",
        "version": "1",
        "stream": True,
        "input": {"text": "hello remote"},
        "principal": {"id": "u", "tenant_id": "t"},
        "cfg": {"a2a_endpoint": ENDPOINT},
        "publish_stream": publish,
        "frames": frames,
    }
    base.update(extra)
    return base


def test_request_shape():
    assert A2A_ENTRYPOINT == "aura:a2a"
    assert is_a2a_entrypoint("aura:a2a") and not is_a2a_entrypoint("aura:createAgent")
    req = build_a2a_request(text="hi", streaming=True)
    body = req["body"]
    assert body["jsonrpc"] == "2.0" and body["method"] == "SendStreamingMessage"
    msg = body["params"]["message"]
    assert msg["role"] == "ROLE_USER" and msg["parts"] == [{"text": "hi"}] and msg["messageId"]
    assert "contextId" not in msg
    assert req["headers"]["A2A-Version"] == "1.0"
    assert req["headers"]["Accept"] == "text/event-stream"
    assert build_a2a_request(text="hi", streaming=False)["body"]["method"] == "SendMessage"


@pytest.mark.asyncio
async def test_streaming_artifacts_split_chunks():
    stream = sse(
        [
            {"task": {"id": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_WORKING"}}},
            {"artifactUpdate": {"taskId": "task-1", "contextId": "ctx-1", "artifact": {"parts": [{"text": "Hel"}]}}},
            {"artifactUpdate": {"taskId": "task-1", "contextId": "ctx-1", "artifact": {"parts": [{"text": "lo"}]}}},
            {"statusUpdate": {"taskId": "task-1", "contextId": "ctx-1", "status": {"state": "TASK_STATE_COMPLETED"}}},
        ]
    )
    cut = len(stream) // 2 + 3
    t = FakeTransport([{"sse": stream, "chunks": [stream[:cut], stream[cut:]]}])
    c = ctx(a2a_transport=t)
    out = await a2a_run_turn(c)
    assert t.calls[0]["url"] == ENDPOINT
    assert t.calls[0]["body"]["params"]["message"]["parts"][0]["text"] == "hello remote"
    assert out["text"] == "Hello" and out["mode"] == "a2a"
    assert out["a2a"] == {"task_id": "task-1", "context_id": "ctx-1", "state": "TASK_STATE_COMPLETED"}
    assert [(f["type"], f["text"], f["agent"]) for f in c["frames"]] == [
        ("token", "Hel", "remote"),
        ("token", "lo", "remote"),
    ]


@pytest.mark.asyncio
async def test_send_message_and_input_required():
    t = FakeTransport(
        [{"json": {"jsonrpc": "2.0", "id": "x", "result": {"message": {"role": "ROLE_AGENT", "parts": [{"text": "hi there"}]}}}}]
    )
    c = ctx(a2a_transport=t, cfg={"a2a_endpoint": ENDPOINT, "a2a_streaming": False})
    out = await a2a_run_turn(c)
    assert t.calls[0]["body"]["method"] == "SendMessage"
    assert out["text"] == "hi there"
    assert [f["text"] for f in c["frames"]] == ["hi there"]

    t2 = FakeTransport(
        [
            {
                "sse": sse(
                    [
                        {
                            "statusUpdate": {
                                "taskId": "task-3",
                                "contextId": "ctx-3",
                                "status": {
                                    "state": "TASK_STATE_INPUT_REQUIRED",
                                    "message": {"role": "ROLE_AGENT", "parts": [{"text": "Where to?"}]},
                                },
                            }
                        }
                    ]
                )
            }
        ]
    )
    out2 = await a2a_run_turn(ctx(a2a_transport=t2))
    assert out2["text"] == "Where to?"
    assert out2["a2a"]["state"] == "TASK_STATE_INPUT_REQUIRED"


@pytest.mark.asyncio
async def test_failures():
    failed = FakeTransport([{"sse": sse([{"statusUpdate": {"taskId": "t", "status": {"state": "TASK_STATE_FAILED"}}}])}])
    with pytest.raises(RuntimeError, match="a2a_task_failed"):
        await a2a_run_turn(ctx(a2a_transport=failed))
    rejected = FakeTransport(
        [{"json": {"jsonrpc": "2.0", "id": "x", "result": {"task": {"id": "t", "status": {"state": "TASK_STATE_REJECTED"}}}}}]
    )
    with pytest.raises(RuntimeError, match="a2a_task_rejected"):
        await a2a_run_turn(ctx(a2a_transport=rejected, cfg={"a2a_endpoint": ENDPOINT, "a2a_streaming": False}))
    rpc_err = FakeTransport([{"json": {"jsonrpc": "2.0", "id": "x", "error": {"code": -32001, "message": "TaskNotFound"}}}])
    with pytest.raises(RuntimeError, match="a2a_rpc_error") as ei:
        await a2a_run_turn(ctx(a2a_transport=rpc_err, cfg={"a2a_endpoint": ENDPOINT, "a2a_streaming": False}))
    assert ei.value.detail == "TaskNotFound"
    with pytest.raises(RuntimeError, match="a2a_http_502"):
        await a2a_run_turn(ctx(a2a_transport=FakeTransport([{"status": 502, "json": {}}])))
    with pytest.raises(RuntimeError, match="a2a_endpoint_required"):
        await a2a_run_turn(ctx(a2a_transport=FakeTransport([]), cfg={}))
    with pytest.raises(RuntimeError, match="a2a_endpoint_invalid"):
        await a2a_run_turn(ctx(a2a_transport=FakeTransport([]), cfg={"a2a_endpoint": "file:///etc/passwd"}))


@pytest.mark.asyncio
async def test_cancel_sends_cancel_task():
    class Ctl:
        cancelled = False

    ctl = Ctl()

    async def publish(_run_id, _frame):
        ctl.cancelled = True

    t = FakeTransport(
        [
            {
                "sse": sse(
                    [
                        {"task": {"id": "task-4", "contextId": "ctx-4", "status": {"state": "TASK_STATE_WORKING"}}},
                        {"artifactUpdate": {"taskId": "task-4", "artifact": {"parts": [{"text": "partial"}]}}},
                        {"statusUpdate": {"taskId": "task-4", "status": {"state": "TASK_STATE_COMPLETED"}}},
                    ]
                )
            },
            {"json": {"jsonrpc": "2.0", "id": "x", "result": {"id": "task-4"}}},
        ]
    )
    with pytest.raises(RuntimeError, match="cancelled"):
        await a2a_run_turn(ctx(a2a_transport=t, run_control=ctl, publish_stream=publish))
    assert len(t.calls) == 2
    assert t.calls[1]["body"]["method"] == "CancelTask"
    assert t.calls[1]["body"]["params"] == {"id": "task-4"}


@pytest.mark.asyncio
async def test_sub_agent_a2a():
    t = FakeTransport([{"sse": sse([{"message": {"role": "ROLE_AGENT", "parts": [{"text": "sub says hi"}]}}])}])
    bound: dict = {}
    frames: list[dict] = []

    async def publish(_run_id, frame):
        frames.append(frame)

    async def resolve(req):
        assert req["kind"] == "agent" and req["name"] == "remote"
        return {"type": "control.resolve.done", "cfg": {"a2a_endpoint": ENDPOINT}, "source": {"entrypoint": "aura:a2a"}}

    class Agent:
        async def ainvoke(self, _inp):
            return {"messages": [{"role": "assistant", "content": "parent done"}]}

    def create_agent(spec):
        bound["tools"] = spec["tools"]
        return Agent()

    await run_agent_turn(
        {
            "run_id": "run-parent",
            "agent": "parent",
            "version": "1",
            "stream": True,
            "input": {"text": "delegate"},
            "principal": {"id": "u", "tenant_id": "t"},
            "cfg": {"sub_agents": [{"name": "remote", "version": "1", "description": "remote A2A"}]},
            "publish_stream": publish,
            "a2a_transport": t,
            "resolve": resolve,
        },
        {"create_agent": create_agent},
    )
    sub = next(x for x in bound["tools"] if isinstance(x, dict) and x.get("name") == "subagent_remote")
    out = await sub["invoke"]({"text": "ask remote"})
    assert out["text"] == "sub says hi" and out["mode"] == "a2a"
    assert t.calls[0]["body"]["params"]["message"]["parts"][0]["text"] == "ask remote"
    assert any(f.get("type") == "token" and f.get("text") == "sub says hi" and f.get("agent") == "remote" for f in frames)


@pytest.mark.asyncio
async def test_default_transport_local_sse_server():
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    seen: dict = {}

    class H(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            seen["version"] = self.headers.get("A2A-Version")
            seen["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(sse([{"message": {"role": "ROLE_AGENT", "parts": [{"text": "over http"}]}}]).encode())

        def log_message(self, *_a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        out = await a2a_run_turn(ctx(cfg={"a2a_endpoint": f"http://127.0.0.1:{srv.server_address[1]}/a2a"}))
    finally:
        srv.shutdown()
    assert out["text"] == "over http"
    assert seen["version"] == "1.0"
    assert seen["body"]["method"] == "SendStreamingMessage"


@pytest.mark.asyncio
async def test_handler_root_a2a():
    t = FakeTransport([{"sse": sse([{"message": {"role": "ROLE_AGENT", "parts": [{"text": "root remote"}]}}])}])

    async def resolve(_req):
        return {"runtime": "python", "cfg": {"a2a_endpoint": ENDPOINT}, "source": {"entrypoint": "aura:a2a"}}

    def create_agent(*_a, **_kw):
        raise AssertionError("create_agent_should_not_run")

    done = await invoke_once(
        {
            "run_id": "019a0000-0000-7000-8000-0000000000a2",
            "agent": "remote",
            "version": "1",
            "stream": False,
            "input": {"text": "root ask"},
            "principal": {"id": "u", "tenant_id": "t"},
        },
        {"resolve": resolve, "a2a_transport": t, "create_agent": create_agent, "llm_gateway_base_url": None},
    )
    assert done["type"] == "agent.invoke.done"
    assert t.calls[0]["body"]["params"]["message"]["parts"][0]["text"] == "root ask"
    assert "root remote" in json.dumps(done)
