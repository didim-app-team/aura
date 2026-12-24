"""Python mcp_invoke handler (M3.6). Fission fastapi-env entry: main(request)."""

from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path
from typing import Any

from fastapi import Request, Response

from factory import _ensure_secrets_resolver_path, open_factory

if not (Path(__file__).resolve().parent / "hitl_approval.py").exists():  # repo layout
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hitl"))
from hitl_approval import JtiCache, check_call, enforce_mode, hitl_event, public_keys, setting  # noqa: E402

EVENT_DENIED = "aura.events.mcp.tool.approval_denied"
_UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_jti = JtiCache()


async def _refused(req: dict[str, Any], resolved: Any, d: dict[str, Any]) -> str | None:
    """Second check of tool approval (hitl-approval.md §5 · parity with Node assertApproved).

    The caller may be a bundle that skipped agent_invoke's gate, so policy and proof are read again here.
    """
    enforce = d.get("hitl_enforce") or enforce_mode()
    if enforce == "off" or req["action"] != "call":
        return None
    error = check_call(
        resolved,
        req,
        keys=public_keys(d.get("hitl_public_keys") or setting("AURA_HITL_PUBLIC_KEYS")),
        jti=d.get("jti") or _jti,
        now=time.time(),
    )
    if error is None:
        return None
    # In shadow agent_invoke may have reported this call already: under its id only one of the two is kept.
    given = req.get("hitl_event_id")
    event_id = given if enforce == "shadow" and isinstance(given, str) and _UUID.fullmatch(given) else None
    detail = {
        "run_id": req.get("run_id") or None,
        "tool_call_id": req.get("tool_call_id") or None,
        "server": req["server"],
        "version": req["version"],
        "tool": req["tool"],
        "principal_id": req["principal"]["id"],
        "reason": error,
        "enforce": enforce,
    }
    try:
        if callable(d.get("publish_event")):
            await d["publish_event"](hitl_event(EVENT_DENIED, req["principal"]["tenant_id"], detail, event_id))
    except Exception as err:
        print(f"hitl: approval_denied event failed: {err}", flush=True)
    return error if enforce == "on" else None


# Sentinel: no inputs on the source → factory reads legacy secrets_ref itself.
_LEGACY = object()


async def _select_resolved_inputs(resolved: dict | None, cfg: dict, d: dict) -> tuple[dict, Any]:
    """inputs → merged cfg / secret_refs (bundle-inputs-user-secrets.md §9.2). Legacy → unchanged."""
    if not isinstance(resolved, dict) or not isinstance(resolved.get("inputs"), list):
        return cfg, _LEGACY
    _ensure_secrets_resolver_path()
    from select_inputs import select_inputs  # type: ignore

    out = await select_inputs(
        resolved["inputs"],
        cfg,
        resolved.get("secret_refs"),
        {"reader": d.get("inputs_reader"), "mount_root": d.get("secrets_mount_root")},
    )
    return out["cfg"], out["secrets"]


def validate_mcp_request(req: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(req, dict):
        return {"ok": False, "error": "request_required"}
    if not isinstance(req.get("server"), str) or not req["server"]:
        return {"ok": False, "error": "server_required"}
    if not isinstance(req.get("version"), str) or not req["version"]:
        req["version"] = "1.0.0"
    action = req.get("action") or "call"
    if action not in ("call", "list"):
        return {"ok": False, "error": "action_invalid"}
    req["action"] = action
    if action == "call" and (not isinstance(req.get("tool"), str) or not req["tool"]):
        return {"ok": False, "error": "tool_required"}
    principal = req.get("principal")
    if not isinstance(principal, dict):
        return {"ok": False, "error": "principal_required"}
    if not isinstance(principal.get("id"), str) or not principal["id"]:
        return {"ok": False, "error": "principal_id_required"}
    if not isinstance(principal.get("tenant_id"), str) or not principal["tenant_id"]:
        return {"ok": False, "error": "principal_tenant_id_required"}
    for k in ("bundle", "bundle_uri", "cfg", "config", "secrets"):
        if k in req and req[k] is not None:
            return {"ok": False, "error": "identifiers_only"}
    return {"ok": True, "req": req}


def assert_runtime_stamp(req: dict[str, Any], resolved_runtime: str | None) -> dict[str, Any]:
    auth = resolved_runtime or "nodejs"
    stamp = req.get("runtime")
    if stamp is not None and stamp != auth:
        return {"ok": False, "error": "runtime_mismatch"}
    if auth != "python":
        return {"ok": False, "error": "wrong_runtime_for_python_function"}
    return {"ok": True, "runtime": auth}


async def invoke_tool_once(req: dict[str, Any], deps: dict[str, Any] | None = None) -> dict[str, Any]:
    d = deps or {}
    v = validate_mcp_request(req)
    if not v.get("ok"):
        return {"type": "mcp.invoke.error", "ok": False, "error": v["error"]}

    resolve = d.get("resolve")
    resolved: dict[str, Any] | None = None
    resolved_runtime = "python"
    cfg: dict[str, Any] = {}
    if callable(resolve):
        resolve_req: dict[str, Any] = {
            "tenant_id": req["principal"]["tenant_id"],
            "kind": "mcp",
            "name": req["server"],
            "version": req["version"],
            "principal": req["principal"],
        }
        if isinstance(req.get("overlay_id"), str) and req["overlay_id"]:
            resolve_req["overlay_id"] = req["overlay_id"]
        resolved = await resolve(resolve_req)
        if isinstance(resolved, dict) and resolved.get("type") == "control.resolve.error":
            return {
                "type": "mcp.invoke.error",
                "ok": False,
                "error": resolved.get("error") or "resolve_failed",
            }
        if isinstance(resolved, dict) and resolved.get("secrets"):
            return {
                "type": "mcp.invoke.error",
                "ok": False,
                "error": "secrets_plaintext_forbidden",
            }
        if isinstance(resolved, dict):
            resolved_runtime = resolved.get("runtime") or "python"
            cfg = resolved.get("cfg") or {}

    rt = assert_runtime_stamp(req, resolved_runtime)
    if not rt.get("ok"):
        return {"type": "mcp.invoke.error", "ok": False, "error": rt["error"]}

    refused = await _refused(req, resolved, d)
    if refused:
        return {"type": "mcp.invoke.error", "ok": False, "error": refused}

    try:
        cfg, selected_secrets = await _select_resolved_inputs(resolved, cfg, d)
    except Exception as err:  # InputsError (code + inputs)
        code = getattr(err, "code", None)
        if code is None:
            raise
        out = {"type": "mcp.invoke.error", "ok": False, "error": code}
        if getattr(err, "inputs", None):
            out["inputs"] = err.inputs
        return out

    source = resolved.get("source") if isinstance(resolved, dict) else {}
    secrets_ref = resolved.get("secrets_ref") if isinstance(resolved, dict) else None
    load_bundle = d.get("load_bundle")
    if not callable(load_bundle):
        import importlib
        import sys
        from pathlib import Path

        here = Path(__file__).resolve().parent
        for cand in (here, here.parent.parent / "object-store"):
            if (cand / "bundle_cache.py").exists():
                p = str(cand)
                if p not in sys.path:
                    sys.path.insert(0, p)
                break
        bundle_cache = importlib.import_module("bundle_cache")

        async def load_bundle(src, _cache=bundle_cache, _tenant=req["principal"]["tenant_id"]):
            return await _cache.load_cached_bundle(
                src,
                {
                    "tenant_id": _tenant,
                    "fetch": d.get("object_fetch"),
                    "endpoint": d.get("object_endpoint"),
                    "region": d.get("object_region"),
                    "access_key_id": d.get("object_access_key_id"),
                    "secret_access_key": d.get("object_secret_access_key"),
                    "cache": d.get("bundle_cache"),
                    "env": d.get("object_env"),
                },
            )

    try:
        factory_deps = {
            "source": source or {},
            "secrets_ref": secrets_ref,
            "fetch": d.get("fetch"),
            "load_bundle": load_bundle,
            "list_tools": d.get("list_tools"),
            "run_tool": d.get("run_tool"),
        }
        if selected_secrets is not _LEGACY:
            factory_deps["secrets"] = selected_secrets
        fac = await open_factory(cfg, factory_deps)
    except RuntimeError as err:
        return {"type": "mcp.invoke.error", "ok": False, "error": str(err)}

    args = req.get("arguments") if isinstance(req.get("arguments"), dict) else {}
    ctx = {
        "server": req["server"],
        "version": req["version"],
        "tool": req.get("tool"),
        "arguments": args,
        "input": args,  # scaffold factories read input
        "principal": req["principal"],
        "cfg": cfg,
        "secrets_ref": secrets_ref,
    }
    if req["action"] == "list":
        listed = await fac["listTools"](ctx)
        tools = listed.get("tools") if isinstance(listed, dict) else listed
        return {
            "type": "mcp.invoke.done",
            "ok": True,
            "action": "list",
            "tools": tools or [],
            "runtime": "python",
        }

    result = await fac["runTool"](ctx)
    return {
        "type": "mcp.tool.done",
        "ok": True,
        "action": "call",
        "tool": req.get("tool"),
        "result": result,
        "runtime": "python",
    }


def _otel_trace():
    """services/otel/python/aura_otel_trace.py (archive: next to handler.py). Missing → None."""
    here = Path(__file__).resolve().parent
    for cand in (here, here.parents[1] / "otel" / "python"):
        if (cand / "aura_otel_trace.py").exists():
            if str(cand) not in sys.path:
                sys.path.insert(0, str(cand))
            import aura_otel_trace

            return aura_otel_trace
    return None


_tracer: Any = None


def _mcp_tracer() -> Any:
    """One tracer per pod; spans go out over the pod's NATS connection."""
    global _tracer
    if _tracer is None:
        otel = _otel_trace()
        if otel is not None:
            from nats_deps import publish_spans

            _tracer = otel.Tracer(publish_spans, service="aura-mcp-invoke")
    return _tracer


async def _traced_tool_once(req: dict[str, Any], d: dict[str, Any]) -> dict[str, Any]:
    """Span under the caller's traceparent (agent-observability-phoenix.md §2). The TOOL span is
    the caller's; this one is the server side of it."""
    tracer = d.get("tracer")
    if tracer is None:
        return await invoke_tool_once(req, d)
    principal = req.get("principal") if isinstance(req.get("principal"), dict) else {}
    span = tracer.start_span(
        "mcp.invoke",
        parent=d.get("traceparent"),
        kind=2,  # SERVER
        attributes={
            "aura.tenant_id": principal.get("tenant_id"),
            "openinference.span.kind": "CHAIN",
            "aura.mcp.server": req.get("server"),
            "aura.mcp.version": req.get("version"),
            "aura.mcp.tool": req.get("tool"),
        },
    )
    try:
        out = await invoke_tool_once(req, d)
        if out.get("ok") is False:
            span.set_error(out.get("error") or "tool_failed")
        else:
            span.set_ok()
        return out
    except BaseException as err:
        span.set_error(err)
        raise
    finally:
        span.end()
        await tracer.flush()


def _json_response(out: dict[str, Any]) -> Response:
    return Response(content=json.dumps(out), media_type="application/json", status_code=200)


async def main(request: Request, deps: dict[str, Any] | None = None) -> Response:
    """Fission python-fastapi-env entry — JSON body → invoke_tool_once → JSON Response."""
    try:
        req = await request.json()
    except Exception:
        req = {}
    if not isinstance(req, dict):
        req = {}
    d = dict(deps or {})
    d.setdefault("traceparent", request.headers.get("x-aura-traceparent") or request.headers.get("traceparent"))
    if (deps is None or "resolve" not in deps) and not callable(d.get("resolve")):
        try:
            from nats_deps import get_resolve, publish_event

            d["resolve"] = await get_resolve()
            d.setdefault("publish_event", publish_event)
            if d.get("tracer") is None:
                d["tracer"] = _mcp_tracer()
        except Exception as exc:
            print(f"mcp-invoke: NATS unavailable: {exc}", file=sys.stderr, flush=True)
            if not isinstance(exc, ImportError):
                return _json_response({"type": "mcp.invoke.error", "ok": False, "error": "nats_unavailable"})
    out = await _traced_tool_once(req, d)
    return _json_response(out)
