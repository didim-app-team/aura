"""pytest — agent_invoke python parity (shared testdata)."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "object-store"))
from bundle_cache import BundleCache  # noqa: E402

import pytest
from starlette.requests import Request

from handler import assert_runtime_stamp, invoke_once, main, validate_invoke_task

FIX = Path(__file__).resolve().parents[1] / "testdata" / "invoke_identifiers_only.json"


@pytest.fixture
def fixtures():
    return json.loads(FIX.read_text())


def test_identifiers_only_reject(fixtures):
    v = validate_invoke_task(fixtures["invalid"])
    assert v["ok"] is False
    assert v["error"] == "identifiers_only"
    spec = validate_invoke_task(fixtures["invalid_spec"])
    assert spec["ok"] is False
    assert spec["error"] == "identifiers_only"


def test_valid_task(fixtures):
    v = validate_invoke_task(fixtures["valid"])
    assert v["ok"] is True


def test_runtime_mismatch():
    r = assert_runtime_stamp({"runtime": "nodejs"}, "python")
    assert r["ok"] is False
    assert r["error"] == "runtime_mismatch"


@pytest.mark.asyncio
async def test_invoke_once_python(fixtures):
    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    out = await invoke_once(fixtures["valid"], {"resolve": resolve})
    assert out["type"] == "agent.invoke.done"
    assert out["ok"] is True
    assert out["runtime"] == "python"


@pytest.mark.asyncio
async def test_invoke_once_applies_cfg(fixtures):
    seen = []

    def create_agent(args):
        seen.append(args)

        class Agent:
            async def invoke(self, _payload):
                return {"content": args["system_prompt"]}

        return Agent()

    async def resolve(_req):
        return {
            "runtime": "python",
            "cfg": {"system_prompt": "You are support.", "tools": []},
        }

    out = await invoke_once(
        fixtures["valid"],
        {"resolve": resolve, "create_agent": create_agent},
    )
    assert out["ok"] is True
    assert out["output"]["text"].startswith("You are support.")
    assert seen[0]["system_prompt"].startswith("You are support.")


@pytest.mark.asyncio
async def test_mcp_tool_gets_server_runtime_and_principal(fixtures):
    """Parity with Node handler: rpc-bridge routes aura.rpc.mcp.tool by req.runtime."""
    sent = []
    resolves = []

    async def resolve(req):
        resolves.append(req)
        if req["kind"] == "mcp":
            return {"runtime": "python" if req["name"] == "weather" else "nodejs"}
        return {"runtime": "python", "cfg": {}}

    async def mcp_tool(req, _meta=None):
        sent.append(req)
        return {"ok": True}

    async def run_turn(task, deps):
        await deps["mcp_tool"]({"action": "call", "server": "weather", "version": "1", "tool": "weather"})
        await deps["mcp_tool"]({"action": "call", "server": "naver-search", "tool": "naver_search"})
        await deps["mcp_tool"]({"action": "call", "server": "x", "runtime": "custom", "function": "f"})
        return {"text": "ok"}

    out = await invoke_once(
        fixtures["valid"],
        {"resolve": resolve, "mcp_tool": mcp_tool, "run_turn": run_turn},
    )
    assert out["ok"] is True
    assert [r.get("runtime") for r in sent] == ["python", "nodejs", "custom"]
    assert all(r["principal"] == fixtures["valid"]["principal"] for r in sent)
    mcp_resolves = [r for r in resolves if r["kind"] == "mcp"]
    assert [(r["name"], r["version"]) for r in mcp_resolves] == [("weather", "1"), ("naver-search", "1")]


class _RecCheckpoints:
    def __init__(self, latest=None, fail=False):
        self.latest, self.fail, self.rows, self.loads = latest, fail, [], []

    async def load_latest(self, tenant_id, run_id):
        self.loads.append((tenant_id, run_id))
        return self.latest

    async def write(self, row):
        if self.fail:
            raise RuntimeError("pg down")
        self.rows.append(row)
        return {"id": f"ck-{len(self.rows)}", "seq": row["seq"]}


@pytest.mark.asyncio
async def test_turn_writes_final_checkpoint_and_resume_continues_seq(fixtures):
    """agent-checkpoints.md — Python parity with Node: final row per turn; resume chains seq/parent."""

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    async def run_turn(_task, _deps):
        return {"text": "ok"}

    store = _RecCheckpoints()
    out = await invoke_once(fixtures["valid"], {"resolve": resolve, "run_turn": run_turn, "checkpoints": store})
    assert out["ok"] is True and store.loads == []
    (row,) = store.rows
    assert (row["kind"], row["seq"], row["parent_id"]) == ("final", 1, None)
    assert row["tenant_id"] == fixtures["valid"]["principal"]["tenant_id"]
    assert row["run_id"] == fixtures["valid"]["run_id"]
    assert row["state"]["output_text"] == "ok"

    store = _RecCheckpoints(latest={"id": "ck-prev", "seq": 3})
    await invoke_once({**fixtures["valid"], "resume": True},
                      {"resolve": resolve, "run_turn": run_turn, "checkpoints": store})
    assert store.loads == [(fixtures["valid"]["principal"]["tenant_id"], fixtures["valid"]["run_id"])]
    (row,) = store.rows
    assert (row["seq"], row["parent_id"]) == (4, "ck-prev")

    # A checkpoint failure does not fail the answered turn.
    out = await invoke_once(fixtures["valid"],
                            {"resolve": resolve, "run_turn": run_turn, "checkpoints": _RecCheckpoints(fail=True)})
    assert out["ok"] is True


@pytest.mark.asyncio
async def test_recall_injects_memory_and_turn_publishes_capture(fixtures):
    """Parity with Node: recall → packed memory in system prompt + mem: evidence; capture at turn end."""
    task = {**fixtures["valid"], "session_id": "s-1"}
    seen_prompts = []
    recalls = []
    captures = []
    frames = []

    def create_agent(args):
        seen_prompts.append(args["system_prompt"])

        class Agent:
            async def invoke(self, _payload):
                return {"content": "answer"}

        return Agent()

    async def resolve(_req):
        return {"runtime": "python", "cfg": {"system_prompt": "Base.", "tools": []}}

    async def recall(req):
        recalls.append(req)
        return {
            "type": "memory.recall.done",
            "payload": {
                "items": [
                    {"memory_type": "long_term", "content": "user likes spicy food"},
                    {"memory_type": "short_term", "content": "name is Minkyung"},
                    {"memory_type": "unknown", "content": "dropped"},
                ]
            },
        }

    async def publish_capture(env):
        captures.append(env)

    async def publish_stream(_run_id, frame=None):
        frames.append(frame or {})

    out = await invoke_once(
        task,
        {
            "resolve": resolve,
            "recall": recall,
            "create_agent": create_agent,
            "publish_capture": publish_capture,
            "publish_stream": publish_stream,
        },
    )
    assert out["ok"] is True
    assert recalls[0]["session_id"] == "s-1"
    assert recalls[0]["query"] == "hi"
    assert recalls[0]["tenant_id"] == task["principal"]["tenant_id"]
    prompt = seen_prompts[0]
    assert prompt.startswith("Base.")
    # Split by session (no session_id: short_term = this conversation, long_term = other conversations).
    assert "[Notes from other conversations]\n" in prompt and "user likes spicy food" in prompt
    assert prompt.split("\n\n[Current time]\n")[0].endswith("[This conversation so far]\nEarlier turns of the current conversation (summarized). "
                           "This is the context the user is talking about now.\nname is Minkyung")
    assert "dropped" not in prompt
    # Evidence arrives as AG-UI RAW, never as answer text (the Chat UI would render it in the bubble).
    raw = [f for f in frames if f.get("type") == "RAW" and (f.get("event") or {}).get("type") == "memory.injected"]
    assert raw and "mem:name is Minkyung" in raw[0]["event"]["text"]
    assert not any(
        f.get("type") == "TEXT_MESSAGE_CONTENT" and str(f.get("delta") or "").startswith("mem:") for f in frames
    )

    assert len(captures) == 1
    env = captures[0]
    assert env["id"] == f"capture:{task['run_id']}"
    assert env["type"] == "memory.capture"
    assert env["tenant_id"] == task["principal"]["tenant_id"]
    assert env["payload"]["session_id"] == "s-1"
    assert env["payload"]["turn_id"] == f"turn:{task['run_id']}"
    assert env["payload"]["principal_id"] == task["principal"]["id"]
    assert env["payload"]["agent_name"] == task["agent"]
    assert env["payload"]["agent_version"] == task["version"]
    assert env["payload"]["text"] == "hi"
    assert env["payload"]["recent_turns"] == [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "answer", "parts": [{"type": "text", "text": "answer"}]},
    ]


@pytest.mark.asyncio
async def test_capture_failure_does_not_fail_turn(fixtures):
    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    async def publish_capture(_env):
        raise RuntimeError("nats down")

    out = await invoke_once(fixtures["valid"], {"resolve": resolve, "publish_capture": publish_capture})
    assert out["ok"] is True


@pytest.mark.asyncio
async def test_eval_principal_skips_capture(fixtures):
    captures = []

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    async def publish_capture(env):
        captures.append(env)

    task = {**fixtures["valid"], "principal": {**fixtures["valid"]["principal"], "id": "aura-eval"}}
    out = await invoke_once(task, {"resolve": resolve, "publish_capture": publish_capture})
    assert out["ok"] is True
    assert captures == []


@pytest.mark.asyncio
async def test_ephemeral_source_skips_capture(fixtures):
    captures = []

    async def resolve(_req):
        return {
            "runtime": "python",
            "cfg": {},
            "source": {"entrypoint": "aura:createAgent", "ephemeral": True},
        }

    async def publish_capture(env):
        captures.append(env)

    out = await invoke_once(fixtures["valid"], {"resolve": resolve, "publish_capture": publish_capture})
    assert out["ok"] is True
    assert captures == []


@pytest.mark.asyncio
async def test_published_source_still_captures(fixtures):
    captures = []

    async def resolve(_req):
        return {
            "runtime": "python",
            "cfg": {},
            "source": {"entrypoint": "aura:createAgent", "ephemeral": False},
        }

    async def publish_capture(env):
        captures.append(env)

    out = await invoke_once(fixtures["valid"], {"resolve": resolve, "publish_capture": publish_capture})
    assert out["ok"] is True
    assert len(captures) == 1


async def _json_request(payload: dict, headers: list[tuple[bytes, bytes]] | None = None) -> Request:
    body = json.dumps(payload).encode("utf-8")

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/",
            "raw_path": b"/",
            "query_string": b"",
            "headers": [(b"content-type", b"application/json"), *(headers or [])],
            "client": ("127.0.0.1", 123),
            "server": ("test", 80),
        },
        receive,
    )


@pytest.mark.asyncio
async def test_main_request_json_roundtrip(fixtures):
    req = await _json_request(fixtures["valid"])

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}, "source": {"entrypoint": "aura:createAgent"}}

    async def publish_stream(_run_id, _frame):
        return None

    async def mcp_tool(_req, _meta=None):
        return {"ok": True}

    # Inject deps so main() does not open a live NATS connection in unit tests.
    resp = await main(
        req,
        {
            "resolve": resolve,
            "publish_stream": publish_stream,
            "mcp_tool": mcp_tool,
            "llm_gateway_base_url": None,
        },
    )
    assert resp.media_type == "application/json"
    body = json.loads(resp.body.decode("utf-8"))
    assert body["type"] == "agent.invoke.done"
    assert body["ok"] is True
    assert body["runtime"] == "python"


@pytest.mark.asyncio
async def test_signed_bundle_run_turn_uses_cache(fixtures):
    src = (
        "def factory(cfg, secrets_ref):\n"
        "    async def runTurn(_ctx):\n"
        "        return {'text': 'bundle:' + str(cfg.get('flag'))}\n"
        "    return {'runTurn': runTurn}\n"
    )
    raw = src.encode("utf-8")
    checksum = "sha256:" + hashlib.sha256(raw).hexdigest()
    tenant = fixtures["valid"]["principal"]["tenant_id"]
    source = {
        "entrypoint": "main:factory",
        "sig_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/sig",
        "checksum": checksum,
        "bundle_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/mod.py",
    }
    calls = {"n": 0}

    async def fetch(_url, _headers):
        calls["n"] += 1
        return {"status": 200, "body": raw}

    cache = BundleCache()

    async def run(flag):
        async def resolve(_req):
            return {
                "runtime": "python",
                "cfg": {"flag": flag},
                "secrets_ref": "secret://demo",
                "source": source,
            }

        task = dict(fixtures["valid"])
        return await invoke_once(
            task,
            {
                "resolve": resolve,
                "object_fetch": fetch,
                "object_endpoint": "http://garage.aura.svc.cluster.local:3900",
                "object_region": "garage",
                "object_access_key_id": "lab-access",
                "object_secret_access_key": "lab-secret-not-for-logs",
                "bundle_cache": cache,
            },
        )

    first = await run("one")
    second = await run("two")
    assert first["output"]["text"] == "bundle:one"
    assert second["output"]["text"] == "bundle:two"
    assert calls["n"] == 1


@pytest.mark.asyncio
async def test_signed_bundle_emits_stream_frames(fixtures):
    """Bundle without publishStream still gets token + run.completed from the handler."""
    src = (
        "def factory(cfg, secrets_ref):\n"
        "    async def runTurn(ctx):\n"
        "        msg = (ctx.get('input') or {}).get('text') or ''\n"
        "        return {'text': f'ack:{msg}'}\n"
        "    return {'runTurn': runTurn}\n"
    )
    raw = src.encode("utf-8")
    checksum = "sha256:" + hashlib.sha256(raw).hexdigest()
    tenant = fixtures["valid"]["principal"]["tenant_id"]
    frames: list[dict] = []

    async def resolve(_req):
        return {
            "runtime": "python",
            "cfg": {},
            "source": {
                "entrypoint": "main:factory",
                "sig_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/sig",
                "checksum": checksum,
                "bundle_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/mod.py",
            },
        }

    async def publish_stream(_run_id, frame):
        frames.append(frame)

    async def fetch(_url, _headers):
        return {"status": 200, "body": raw}

    task = dict(fixtures["valid"])
    task["stream"] = True
    task["input"] = {"text": "hi"}
    out = await invoke_once(
        task,
        {
            "resolve": resolve,
            "publish_stream": publish_stream,
            "object_fetch": fetch,
            "object_endpoint": "http://garage.aura.svc.cluster.local:3900",
            "object_region": "garage",
            "object_access_key_id": "lab-access",
            "object_secret_access_key": "lab-secret-not-for-logs",
            "bundle_cache": BundleCache(),
        },
    )
    assert out["ok"] is True
    assert out["output"]["text"] == "ack:hi"
    types = [f.get("type") for f in frames]
    assert types[0] == "RUN_STARTED"
    assert "TEXT_MESSAGE_CONTENT" in types or "token" in types
    assert types[-1] == "RUN_FINISHED"
    assert [
        f.get("text") or f.get("delta")
        for f in frames
        if f.get("type") in ("token", "TEXT_MESSAGE_CONTENT")
    ] == ["ack:hi"]


@pytest.mark.asyncio
async def test_signed_bundle_does_not_duplicate_streamed_token(fixtures):
    src = (
        "def factory(cfg, secrets_ref):\n"
        "    async def runTurn(ctx):\n"
        "        pub = ctx.get('publishStream') or ctx.get('publish_stream')\n"
        "        if callable(pub):\n"
        "            await pub(ctx.get('run_id'), {'type': 'token', 'text': 'ack:hi'})\n"
        "        return {'text': 'ack:hi'}\n"
        "    return {'runTurn': runTurn}\n"
    )
    raw = src.encode("utf-8")
    checksum = "sha256:" + hashlib.sha256(raw).hexdigest()
    tenant = fixtures["valid"]["principal"]["tenant_id"]
    frames: list[dict] = []

    async def resolve(_req):
        return {
            "runtime": "python",
            "cfg": {},
            "source": {
                "entrypoint": "main:factory",
                "sig_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/sig",
                "checksum": checksum,
                "bundle_uri": f"s3://aura-content/tenants/{tenant}/bundles/agent/demo/1/mod.py",
            },
        }

    async def publish_stream(_run_id, frame):
        frames.append(frame)

    async def fetch(_url, _headers):
        return {"status": 200, "body": raw}

    task = dict(fixtures["valid"])
    task["stream"] = True
    out = await invoke_once(
        task,
        {
            "resolve": resolve,
            "publish_stream": publish_stream,
            "object_fetch": fetch,
            "object_endpoint": "http://garage.aura.svc.cluster.local:3900",
            "object_region": "garage",
            "object_access_key_id": "lab-access",
            "object_secret_access_key": "lab-secret-not-for-logs",
            "bundle_cache": BundleCache(),
        },
    )
    assert out["ok"] is True
    assert [
        f.get("text") or f.get("delta")
        for f in frames
        if f.get("type") in ("token", "TEXT_MESSAGE_CONTENT")
    ] == ["ack:hi"]
    assert frames[-1].get("type") == "RUN_FINISHED"


@pytest.mark.asyncio
async def test_platform_marker_skips_get_object(fixtures):
    calls = {"n": 0}

    async def fetch(_url, _headers):
        calls["n"] += 1
        return {"status": 200, "body": b""}

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}, "source": {"entrypoint": "aura:createAgent"}}

    out = await invoke_once(
        fixtures["valid"],
        {
            "resolve": resolve,
            "object_fetch": fetch,
            "llm_gateway_base_url": None,
        },
    )
    assert out["ok"] is True
    assert calls["n"] == 0


@pytest.mark.asyncio
async def test_task_messages_become_llm_history(fixtures):
    """Chat UI sends prior turns as top-level messages (AG-UI RunAgentInput)."""
    task = {
        **fixtures["valid"],
        "session_id": "s-h",
        "input": {"text": "서울"},
        "messages": [
            {"role": "user", "content": "오늘 날씨"},
            {"role": "assistant", "content": "지역을 알려주세요"},
            {"role": "user", "content": "서울"},
        ],
    }
    payloads = []

    def create_agent(_args):
        class Agent:
            async def invoke(self, payload):
                payloads.append(payload)
                return {"content": "ok"}

        return Agent()

    async def resolve(_req):
        return {"runtime": "python", "cfg": {"tools": []}}

    out = await invoke_once(task, {"resolve": resolve, "create_agent": create_agent})
    assert out["ok"] is True
    assert payloads[0]["messages"] == [
        {"role": "user", "content": "오늘 날씨"},
        {"role": "assistant", "content": "지역을 알려주세요"},
        {"role": "user", "content": "서울"},
    ]


class _RecTracer:
    """Records spans; same surface as aura_otel_trace.Tracer."""

    def __init__(self):
        self.spans, self.flushes = [], 0

    def start_span(self, name, *, parent=None, kind=1, attributes=None, **_):
        tracer = self

        class S:
            def __init__(s):
                s.name, s.parent, s.kind, s.attributes = name, parent, kind, dict(attributes or {})
                s.status, s.ended, s.id = None, False, f"{len(tracer.spans) + 1:016x}"

            def traceparent(s):
                return f"00-{'a' * 32}-{s.id}-01"

            def set_ok(s):
                s.status = s.status or "ok"
                return s

            def set_error(s, err):
                s.status = f"error:{err}"
                return s

            def end(s):
                s.ended = True

        s = S()
        self.spans.append(s)
        return s

    async def flush(self):
        self.flushes += 1


CALLER_TP = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
ROUTER_TP = "00-0af7651916cd43dd8448eb211c80319c-1111111111111111-01"


@pytest.mark.asyncio
async def test_spans_agent_and_tool_under_caller_traceparent(fixtures):
    """agent-observability-phoenix.md §2 — agent span ← caller · TOOL span per MCP call · no LLM span."""
    tracer, sent, models = _RecTracer(), [], []
    task = {**fixtures["valid"], "session_id": "sess-t"}

    async def resolve(req):
        return {"runtime": "python", "cfg": {"tools": []}}

    async def mcp_tool(req, meta=None):
        sent.append(meta)
        return {"ok": True}

    def create_agent(args):
        models.append(args["model"])

        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    async def run_turn(_task, deps):
        await deps["mcp_tool"]({"action": "call", "server": "weather", "tool": "now"})
        return {"text": "ok"}

    out = await invoke_once(task, {"resolve": resolve, "mcp_tool": mcp_tool, "run_turn": run_turn,
                                   "tracer": tracer, "traceparent": CALLER_TP})
    assert out["ok"] is True
    agent, tool = tracer.spans
    assert (agent.name, agent.parent) == ("agent.invoke", CALLER_TP)
    assert agent.attributes["aura.tenant_id"] == task["principal"]["tenant_id"]
    assert agent.attributes["aura.run_id"] == task["run_id"]
    assert agent.attributes["session.id"] == "sess-t"
    assert agent.attributes["openinference.span.kind"] == "AGENT"
    assert tool.parent == agent.traceparent()
    assert tool.attributes["openinference.span.kind"] == "TOOL"
    assert tool.attributes["aura.mcp.tool"] == "now"
    assert agent.status == tool.status == "ok" and agent.ended and tool.ended
    assert sent == [{"traceparent": tool.traceparent(), "timeout_s": 27.0}]
    assert tracer.flushes == 1

    # Default turn: its Gateway requests carry the agent span's traceparent; still no LLM span here.
    tracer = _RecTracer()
    await invoke_once(task, {"resolve": resolve, "create_agent": create_agent, "tracer": tracer,
                             "llm_gateway_base_url": "http://aura-llm-gateway.aura.svc.cluster.local:8080",
                             "llm_transport": lambda _r: {"status": 200, "body": {}}})
    assert [s.name for s in tracer.spans] == ["agent.invoke"]
    req = models[0]._build_request([])
    assert req["traceparent"] == tracer.spans[0].traceparent()
    assert (req["session_id"], req["run_id"]) == ("sess-t", task["run_id"])
    assert "capture_content" not in req, "capture off unless resolve opts in"


@pytest.mark.asyncio
async def test_capture_content_opt_in_reaches_gateway_requests(fixtures):
    """agent-observability-phoenix.md §4 — resolve `capture_content: true` → Gateway header flag."""
    models = []

    async def resolve(_req):
        return {"runtime": "python", "cfg": {"tools": []}, "capture_content": True}

    def create_agent(args):
        models.append(args["model"])

        class Agent:
            async def invoke(self, _payload):
                return {"content": "ok"}

        return Agent()

    await invoke_once(fixtures["valid"], {"resolve": resolve, "create_agent": create_agent,
                                          "llm_gateway_base_url": "http://aura-llm-gateway.aura.svc.cluster.local:8080",
                                          "llm_transport": lambda _r: {"status": 200, "body": {}}})
    assert models[0]._build_request([])["capture_content"] is True


@pytest.mark.asyncio
async def test_agent_span_error_and_untraced_pass_through(fixtures):
    tracer, sent = _RecTracer(), []

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    async def boom(_task, _deps):
        raise ValueError("boom")

    out = await invoke_once(fixtures["valid"], {"resolve": resolve, "run_turn": boom, "tracer": tracer})
    # "boom" happens to look like a code; test_run_errors.py covers real messages.
    assert out == {"type": "agent.invoke.error", "ok": False, "error": "boom"}
    assert tracer.spans[0].status == "error:boom" and tracer.spans[0].ended

    tracer = _RecTracer()
    out = await invoke_once({**fixtures["valid"], "runtime": "nodejs"}, {"resolve": resolve, "tracer": tracer})
    assert out["ok"] is False
    assert tracer.spans[0].status == f"error:{out['error']}"

    async def mcp_tool(req, meta=None):
        sent.append(meta)
        return {"ok": True}

    async def run_turn(_task, deps):
        await deps["mcp_tool"]({"action": "call", "server": "weather", "tool": "now"})
        return {"text": "ok"}

    await invoke_once(fixtures["valid"], {"resolve": resolve, "mcp_tool": mcp_tool, "run_turn": run_turn,
                                          "traceparent": CALLER_TP})
    assert sent == [{"traceparent": CALLER_TP, "timeout_s": 27.0}]


@pytest.mark.asyncio
async def test_main_reads_traceparent_header(fixtures):
    tracer = _RecTracer()
    # x-aura-traceparent wins over the traceparent the Fission Router rewrote.
    req = await _json_request(fixtures["valid"], [(b"traceparent", ROUTER_TP.encode()),
                                                  (b"x-aura-traceparent", CALLER_TP.encode())])

    async def resolve(_req):
        return {"runtime": "python", "cfg": {}, "source": {"entrypoint": "aura:createAgent"}}

    async def publish_stream(_run_id, _frame):
        return None

    async def mcp_tool(_req, _meta=None):
        return {"ok": True}

    await main(req, {"resolve": resolve, "publish_stream": publish_stream, "mcp_tool": mcp_tool,
                     "llm_gateway_base_url": None, "tracer": tracer})
    assert tracer.spans[0].parent == CALLER_TP
