"""Python agent_invoke handler (M3.6). Fission fastapi-env entry: main(request)."""

from __future__ import annotations

import asyncio
import json
import os
from typing import Any

from fastapi import Request, Response

DEFAULT_LLM_GATEWAY_URL = "http://aura-llm-gateway.aura.svc.cluster.local:8080"


def resolve_llm_gateway_base_url(deps: dict[str, Any] | None) -> str | None:
    """deps/env only — cluster default is applied in main(), not invoke_once."""
    d = deps or {}
    if "llm_gateway_base_url" in d:
        return d.get("llm_gateway_base_url")
    if "llmGatewayBaseUrl" in d:
        return d.get("llmGatewayBaseUrl")
    env = os.environ.get("AURA_LLM_GATEWAY_URL")
    if env and str(env).strip():
        return str(env).strip()
    return None


async def _noop_publish(_run_id: str, _frame: dict[str, Any] | None = None) -> None:
    return None


def validate_invoke_task(task: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(task, dict):
        return {"ok": False, "error": "task_required"}
    if not isinstance(task.get("run_id"), str) or not task["run_id"]:
        return {"ok": False, "error": "run_id_required"}
    if not isinstance(task.get("agent"), str) or not task["agent"]:
        return {"ok": False, "error": "agent_required"}
    if not isinstance(task.get("version"), str) or not task["version"]:
        return {"ok": False, "error": "version_required"}
    principal = task.get("principal")
    if not isinstance(principal, dict):
        return {"ok": False, "error": "principal_required"}
    if not isinstance(principal.get("id"), str) or not principal["id"]:
        return {"ok": False, "error": "principal_id_required"}
    if not isinstance(principal.get("tenant_id"), str) or not principal["tenant_id"]:
        return {"ok": False, "error": "principal_tenant_id_required"}
    # AG-UI RunAgentInput fields (messages/tools/context/state/forwardedProps) allowed.
    for k in ("bundle", "bundle_uri", "cfg", "config", "secrets", "system_prompt", "sub_agents"):
        if k in task and task[k] is not None:
            return {"ok": False, "error": "identifiers_only"}
    return {"ok": True, "task": task}


def assert_runtime_stamp(task: dict[str, Any], resolved_runtime: str | None) -> dict[str, Any]:
    """Stamp may be present; resolve.runtime is authoritative."""
    auth = resolved_runtime or "nodejs"
    stamp = task.get("runtime")
    if stamp is not None and stamp != auth:
        return {"ok": False, "error": "runtime_mismatch"}
    if auth != "python":
        return {"ok": False, "error": "wrong_runtime_for_python_function"}
    return {"ok": True, "runtime": auth}


def _wrap_publish(raw_publish, task: dict[str, Any] | None = None):
    from ag_ui_emit import AgUiPublisher

    seen = {"token": 0, "tool_started": 0}
    tmeta = task or {}
    ag = AgUiPublisher(
        raw_publish if callable(raw_publish) else _noop_publish,
        run_id=tmeta.get("run_id"),
        session_id=tmeta.get("session_id"),
        agent=tmeta.get("agent"),
        version=tmeta.get("version"),
    )

    async def publish(run_id: str, frame: dict[str, Any] | None = None) -> None:
        t = (frame or {}).get("type")
        if t in ("token", "TEXT_MESSAGE_CONTENT"):
            seen["token"] += 1
        if t in ("tool.started", "TOOL_CALL_START"):
            seen["tool_started"] += 1
        await ag.publish(run_id, frame or {})

    return publish, seen


async def _finish_stream(
    *,
    stream: bool,
    publish,
    seen: dict[str, int],
    run_id: str,
    task: dict[str, Any],
    turn: dict[str, Any] | None,
) -> None:
    if not stream:
        return
    turn_out = turn if isinstance(turn, dict) else {}
    if turn_out.get("toolResult") is not None and seen["tool_started"] == 0:
        tr = turn_out["toolResult"]
        inp = task.get("input") if isinstance(task.get("input"), dict) else {}
        tool_req = inp.get("tool") if isinstance(inp.get("tool"), dict) else {}
        tool_name = tool_req.get("name") or tool_req.get("tool") or (tr.get("tool") if isinstance(tr, dict) else None) or "tool"
        server = tool_req.get("server") or (tr.get("server") if isinstance(tr, dict) else None)
        await publish(run_id, {"type": "tool.started", "tool": tool_name, "server": server})
        await publish(
            run_id,
            {
                "type": "tool.finished",
                "tool": tool_name,
                "server": server,
                "ok": not (isinstance(tr, dict) and tr.get("ok") is False),
            },
        )
    text = turn_out.get("text")
    if isinstance(text, str) and text and seen["token"] == 0:
        await publish(run_id, {"type": "token", "text": text})
    await publish(run_id, {"type": "run.completed"})


def _done_body(task: dict[str, Any], text: str) -> dict[str, Any]:
    return {
        "type": "agent.invoke.done",
        "ok": True,
        "run_id": task["run_id"],
        "runtime": "python",
        "agent": task["agent"],
        "output": {"text": text or ""},
    }


async def invoke_once(task: dict[str, Any], deps: dict[str, Any] | None = None) -> dict[str, Any]:
    d = deps or {}
    v = validate_invoke_task(task)
    if not v.get("ok"):
        return {"type": "agent.invoke.error", "ok": False, "error": v["error"]}

    stream = task.get("stream", True) is not False
    publish, seen = _wrap_publish(d.get("publish_stream") or _noop_publish, task)

    resolve = d.get("resolve")
    resolved_runtime = "python"
    resolved = None
    if callable(resolve):
        resolved = await resolve(
            {
                "tenant_id": task["principal"]["tenant_id"],
                "kind": "agent",
                "name": task["agent"],
                "version": task["version"],
                "principal": task["principal"],
            }
        )
        if isinstance(resolved, dict) and resolved.get("runtime"):
            resolved_runtime = resolved["runtime"]
        if isinstance(resolved, dict) and resolved.get("secrets"):
            return {
                "type": "agent.invoke.error",
                "ok": False,
                "error": "secrets_plaintext_forbidden",
            }
        cfg = resolved.get("cfg") if isinstance(resolved, dict) else {}
        if not isinstance(cfg, dict):
            cfg = {}
    else:
        cfg = {}

    rt = assert_runtime_stamp(task, resolved_runtime)
    if not rt.get("ok"):
        return {"type": "agent.invoke.error", "ok": False, "error": rt["error"]}

    control = d.get("run_control")
    control_task = None
    if stream and control is None and callable(d.get("subscribe_control")):
        from run_control import RunControl, pump_control

        control = RunControl()
        d["run_control"] = control
        sub_ctrl = d["subscribe_control"]

        async def _subscribe(_subject: str):
            async for m in sub_ctrl(task["run_id"]):
                yield m

        control_task = asyncio.create_task(
            pump_control(run_id=task["run_id"], subscribe=_subscribe, control=control)
        )

    async def _stop_control() -> None:
        if control_task is not None and not control_task.done():
            control_task.cancel()
            try:
                await control_task
            except (asyncio.CancelledError, Exception):
                pass

    try:
        if stream:
            await publish(
                task["run_id"],
                {
                    "type": "run.started",
                    "run_id": task["run_id"],
                    "session_id": task.get("session_id"),
                    "agent": task["agent"],
                    "version": task["version"],
                },
            )

        if control is not None and getattr(control, "cancelled", False):
            if stream:
                await publish(task["run_id"], {"type": "error", "message": "cancelled"})
            return {"type": "agent.invoke.error", "ok": False, "error": "cancelled"}

        source = resolved.get("source") if isinstance(resolved, dict) else {}
        mcp_tool = d.get("mcp_tool") or d.get("mcpTool")
        try:
            from bundle_turn import open_agent_turn

            bundled = await open_agent_turn(
                resolved if isinstance(resolved, dict) else None,
                d,
                task["principal"]["tenant_id"],
            )
        except RuntimeError as err:
            if stream:
                await publish(task["run_id"], {"type": "error", "message": str(err)})
            return {"type": "agent.invoke.error", "ok": False, "error": str(err)}

        if callable(bundled):
            turn = await bundled(
                {
                    "run_id": task["run_id"],
                    "agent": task["agent"],
                    "version": task["version"],
                    "input": task.get("input") or {},
                    "principal": task["principal"],
                    "cfg": cfg,
                    "source": source or {},
                    "secrets_ref": resolved.get("secrets_ref") if isinstance(resolved, dict) else None,
                    "stream": stream,
                    "publishStream": publish,
                    "publish_stream": publish,
                    "mcpTool": mcp_tool,
                    "mcp_tool": mcp_tool,
                    "run_control": control,
                }
            )
            text = (turn or {}).get("text") if isinstance(turn, dict) else ""
            await _finish_stream(
                stream=stream,
                publish=publish,
                seen=seen,
                run_id=task["run_id"],
                task=task,
                turn=turn if isinstance(turn, dict) else None,
            )
            return _done_body(task, text or "")

        run_turn = d.get("run_turn")
        if callable(run_turn):
            result = await run_turn(task, {**d, "publish_stream": publish, "run_control": control})
            if isinstance(result, dict):
                result.setdefault("type", "agent.invoke.done")
                result.setdefault("ok", True)
                text = ""
                if isinstance(result.get("output"), dict):
                    text = str(result["output"].get("text") or "")
                elif isinstance(result.get("text"), str):
                    text = result["text"]
                await _finish_stream(
                    stream=stream,
                    publish=publish,
                    seen=seen,
                    run_id=task["run_id"],
                    task=task,
                    turn={"text": text, "toolResult": result.get("toolResult")},
                )
                return result

        from run_turn import run_agent_turn

        turn_opts: dict[str, Any] = {}
        if callable(d.get("create_agent")):
            turn_opts["create_agent"] = d["create_agent"]
        if d.get("chat_model") is not None:
            turn_opts["chat_model"] = d["chat_model"]
        turn = await run_agent_turn(
            {
                "run_id": task["run_id"],
                "agent": task["agent"],
                "version": task["version"],
                "input": task.get("input") or {},
                "principal": task["principal"],
                "cfg": cfg,
                "source": source or {},
                "stream": stream,
                "publish_stream": publish,
                "mcp_tool": mcp_tool,
                "resolve": resolve,
                "depth": 1,
                "agent_stack": [],
                "memory_text": "",
                "llm_gateway_base_url": resolve_llm_gateway_base_url(d),
                "llm_transport": d.get("llm_transport"),
                "route_pin": d.get("route_pin"),
                "run_control": control,
            },
            turn_opts,
        )
        text = (turn or {}).get("text") if isinstance(turn, dict) else ""
        await _finish_stream(
            stream=stream,
            publish=publish,
            seen=seen,
            run_id=task["run_id"],
            task=task,
            turn=turn if isinstance(turn, dict) else None,
        )
        return _done_body(task, text or "")
    finally:
        await _stop_control()


async def main(request: Request, deps: dict[str, Any] | None = None) -> Response:
    """Fission python-fastapi-env entry — JSON body → invoke_once → JSON Response."""
    try:
        task = await request.json()
    except Exception:
        task = {}
    if not isinstance(task, dict):
        task = {}
    d = dict(deps or {})
    if not (
        callable(d.get("resolve"))
        and callable(d.get("publish_stream") or d.get("publishStream"))
        and callable(d.get("mcp_tool") or d.get("mcpTool"))
    ):
        try:
            from nats_deps import get_nats_deps

            nats_ready = await get_nats_deps()
            if not callable(d.get("resolve")):
                d["resolve"] = nats_ready["resolve"]
            if not callable(d.get("recall")):
                d["recall"] = nats_ready["recall"]
            if not callable(d.get("mcp_tool") or d.get("mcpTool")):
                d["mcp_tool"] = nats_ready["mcp_tool"]
            if not callable(d.get("publish_stream") or d.get("publishStream")):
                d["publish_stream"] = nats_ready["publish_stream"]
            if not callable(d.get("subscribe_control")):
                d["subscribe_control"] = nats_ready.get("subscribe_control")
        except Exception:
            pass
    if not callable(d.get("publish_stream")) and callable(d.get("publishStream")):
        d["publish_stream"] = d["publishStream"]
    if not callable(d.get("mcp_tool")) and callable(d.get("mcpTool")):
        d["mcp_tool"] = d["mcpTool"]
    if "llm_gateway_base_url" not in d and "llmGatewayBaseUrl" not in d:
        d["llm_gateway_base_url"] = (
            os.environ.get("AURA_LLM_GATEWAY_URL") or DEFAULT_LLM_GATEWAY_URL
        )
    out = await invoke_once(task, d)
    return Response(
        content=json.dumps(out),
        media_type="application/json",
        status_code=200,
    )
