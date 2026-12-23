"""pytest — mcp_invoke python parity (shared testdata)."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "object-store"))
from bundle_cache import BundleCache  # noqa: E402

import pytest
from starlette.requests import Request

from handler import invoke_tool_once, main, validate_mcp_request

FIX = Path(__file__).resolve().parents[1] / "testdata" / "mcp_identifiers_only.json"


@pytest.fixture
def fixtures():
    return json.loads(FIX.read_text())


def test_identifiers_only_reject(fixtures):
    v = validate_mcp_request(fixtures["invalid"])
    assert v["ok"] is False
    assert v["error"] == "identifiers_only"


def test_valid_list(fixtures):
    v = validate_mcp_request(dict(fixtures["valid_list"]))
    assert v["ok"] is True


@pytest.mark.asyncio
async def test_list_tools(fixtures):
    async def resolve(_req):
        return {"runtime": "python", "cfg": {}}

    out = await invoke_tool_once(dict(fixtures["valid_list"]), {"resolve": resolve})
    assert out["ok"] is False
    assert out["error"] == "mcp_backend_missing"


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
    req = await _json_request(dict(fixtures["valid_list"]))
    resp = await main(req, {"resolve": None})
    assert resp.media_type == "application/json"
    body = json.loads(resp.body.decode("utf-8"))
    assert body["ok"] is False
    assert body["error"] == "mcp_backend_missing"


@pytest.mark.asyncio
async def test_overlay_acl_denied_surfaces_error(fixtures):
    req = dict(fixtures["valid_list"])
    req["overlay_id"] = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    async def deny_resolve(_r):
        return {"type": "control.resolve.error", "error": "acl_denied"}
    out = await invoke_tool_once(req, {"resolve": deny_resolve})
    assert out["ok"] is False
    assert out["error"] == "acl_denied"


@pytest.mark.asyncio
async def test_default_load_bundle_caches_bytes(fixtures):
    fx = json.loads((Path(__file__).resolve().parents[1] / "testdata" / "mcp_bundle.json").read_text())
    raw = fx["py"].encode("utf-8")
    checksum = "sha256:" + hashlib.sha256(raw).hexdigest()
    tenant = fixtures["valid_list"]["principal"]["tenant_id"]
    source = {
        "entrypoint": fx["entrypoint"],
        "sig_uri": fx["sig_uri"],
        "checksum": checksum,
        "bundle_uri": f"s3://aura-content/tenants/{tenant}/bundles/mcp/demo/1/mod.py",
    }
    calls = {"n": 0}

    async def fetch(_url, _headers):
        calls["n"] += 1
        return {"status": 200, "body": raw}

    cache = BundleCache()

    async def resolve(flag):
        async def _resolve(_req):
            return {
                "runtime": "python",
                "cfg": {"flag": flag},
                "secrets_ref": "secret://demo",
                "source": source,
            }

        return _resolve

    deps = {
        "object_fetch": fetch,
        "object_endpoint": "http://rustfs.aura.svc.cluster.local:9000",
        "object_region": "us-east-1",
        "object_access_key_id": "lab-access",
        "object_secret_access_key": "lab-secret-not-for-logs",
        "bundle_cache": cache,
    }
    req = dict(fixtures["valid_list"])
    first = await invoke_tool_once(req, {**deps, "resolve": await resolve(True)})
    call = dict(fixtures["valid_list"])
    call["action"] = "call"
    call["tool"] = "echo"
    second = await invoke_tool_once(call, {**deps, "resolve": await resolve(False)})
    assert first["ok"] is True
    assert second["ok"] is True
    assert second["result"]["cfg_flag"] is False
    assert calls["n"] == 1


def _inputs_setup(fixtures, cfg=None, secret_refs=None, seen=None):
    fx = json.loads((Path(__file__).resolve().parents[1] / "testdata" / "mcp_bundle.json").read_text())
    raw = fx["py"].encode("utf-8")
    source = {
        "entrypoint": fx["entrypoint"],
        "sig_uri": fx["sig_uri"],
        "checksum": "sha256:" + hashlib.sha256(raw).hexdigest(),
        "bundle_uri": "s3://aura-content/tenants/t/bundles/mcp/demo/1/mod.py",
    }

    async def resolve(r):
        if seen is not None:
            seen.append(r)
        return {
            "type": "control.resolve.done",
            "runtime": "python",
            "cfg": {"flag": "overlay-flag"} if cfg is None else cfg,
            "secrets_ref": "k8s:secret/legacy-should-be-ignored",
            "source": source,
            "inputs": [
                {"name": "flag", "type": "string", "required": True, "user_editable": True},
                {"name": "token", "type": "string", "secret": True, "required": True, "user_editable": True},
            ],
            "secret_refs": {"token": "k8s:secret/aura-mcp-secrets/aus-me#value"} if secret_refs is None else secret_refs,
        }

    store = {
        "aura-mcp-secrets/admin": {"token": "admin-token"},
        "aura-mcp-secrets/aus-me": {"value": "my-token"},
    }

    class Reader:
        async def read(self, ns, name):
            hit = store.get(f"{ns}/{name}")
            if hit is None:
                from select_inputs import InputsError

                raise InputsError("secrets_unresolved")
            return dict(hit)

    async def load_bundle(_src):
        return raw

    req = dict(fixtures["valid_list"])
    req["action"] = "call"
    req["tool"] = "echo"
    return req, {"resolve": resolve, "load_bundle": load_bundle, "inputs_reader": Reader()}


@pytest.mark.asyncio
async def test_inputs_overlay_merged_refs_and_overlay_id(fixtures):
    seen = []
    req, deps = _inputs_setup(fixtures, seen=seen)
    req["overlay_id"] = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    out = await invoke_tool_once(req, deps)
    assert out["ok"] is True
    assert seen[0]["overlay_id"] == "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    assert out["result"]["secrets_ref"] == {"token": "my-token"}
    assert out["result"]["cfg_flag"] == "overlay-flag"


@pytest.mark.asyncio
async def test_inputs_required_and_dangling(fixtures):
    req, deps = _inputs_setup(fixtures, cfg={}, secret_refs={})
    out = await invoke_tool_once(req, deps)
    assert out["ok"] is False
    assert out["error"] == "inputs_required"
    assert out["inputs"] == ["flag", "token"]

    req, deps = _inputs_setup(
        fixtures, secret_refs={"token": "k8s:secret/aura-mcp-secrets/aus-gone#value"}
    )
    out = await invoke_tool_once(req, deps)
    assert out["error"] == "secrets_personal_unresolved"
    assert out["inputs"] == ["token"]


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
async def test_main_span_under_caller_traceparent(fixtures):
    """agent-observability-phoenix.md §2 — server side of the caller's TOOL span."""
    tracer = _RecTracer()
    req = await _json_request(dict(fixtures["valid_list"]), [(b"traceparent", ROUTER_TP.encode()),
                                                             (b"x-aura-traceparent", CALLER_TP.encode())])
    resp = await main(req, {"resolve": None, "tracer": tracer})
    body = json.loads(resp.body.decode("utf-8"))
    (span,) = tracer.spans
    assert (span.name, span.parent) == ("mcp.invoke", CALLER_TP)
    assert span.attributes["aura.tenant_id"] == fixtures["valid_list"]["principal"]["tenant_id"]
    assert span.attributes["aura.mcp.server"] == fixtures["valid_list"]["server"]
    assert span.status == f"error:{body['error']}" and span.ended
    assert tracer.flushes == 1
