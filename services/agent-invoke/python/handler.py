"""Python agent_invoke handler (M3.6). Fission fastapi-env entry: main(request)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from typing import Any

from pathlib import Path

from fastapi import Request, Response

from run_errors import log_run_error, run_error_code
from tool_gate import FUNCTION_TIMEOUT_S, RunCancelled, ToolGate
from turn_time import turn_time

# Less what the run needs to say how it ended.
TOOL_DEADLINE_S = FUNCTION_TIMEOUT_S - 5.0
MIN_TOOL_S = 1.0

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
    from answer_sources import SOURCES_EVENT, is_issued_sources
    from transcript_parts import TranscriptCollector

    # Chat History parts: tap the AG-UI events this handler publishes (outside any bundle).
    transcript = TranscriptCollector()
    base = raw_publish if callable(raw_publish) else _noop_publish

    async def tapped(run_id, event):
        transcript.consume(event)
        return await base(run_id, event)

    seen: dict[str, Any] = {"token": 0, "tool_started": 0, "transcript": transcript}
    tmeta = task or {}
    ag = AgUiPublisher(
        tapped,
        run_id=tmeta.get("run_id"),
        session_id=tmeta.get("session_id"),
        agent=tmeta.get("agent"),
        version=tmeta.get("version"),
    )

    async def publish(run_id: str, frame: dict[str, Any] | None = None) -> None:
        t = (frame or {}).get("type")
        # Only the runtime vouches for sources: a bundle cannot send its own.
        if t == "CUSTOM" and frame.get("name") == SOURCES_EVENT and not is_issued_sources(frame.get("value")):
            return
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
        from run_turn import tool_call_frames

        started, finished = tool_call_frames(tool_name, server, tool_req.get("arguments") or {})
        await publish(run_id, started)
        await publish(run_id, finished(tr))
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


# Recall inject (agent-inject-contract) — parity with nodejs/handler.js packRecallItems.
SHORT_TERM_ITEM_CAP = 4
TOKEN_BUDGET = {"short_term": 512, "episodic": 768, "long_term_semantic": 768}


def estimate_tokens(text: Any) -> int:
    s = text if isinstance(text, str) else ""
    return -(-len(s.encode("utf-8")) // 4)


def pack_recall_items(items: Any) -> dict[str, list[dict[str, Any]]]:
    short_term: list[dict[str, Any]] = []
    episodic: list[dict[str, Any]] = []
    long_term_semantic: list[dict[str, Any]] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        content = item.get("content")
        if not isinstance(content, str) or not content:
            continue
        mt = item.get("memory_type")
        if mt == "short_term":
            if len(short_term) < SHORT_TERM_ITEM_CAP:
                short_term.append(item)
        elif mt == "episodic":
            episodic.append(item)
        elif mt in ("long_term", "semantic"):
            long_term_semantic.append(item)

    def trim(arr: list[dict[str, Any]], budget: int) -> list[dict[str, Any]]:
        out, used = [], 0
        for it in arr:
            t = estimate_tokens(it["content"])
            if used + t > budget:
                break
            out.append(it)
            used += t
        return out

    return {
        "short_term": trim(short_term, TOKEN_BUDGET["short_term"]),
        "episodic": trim(episodic, TOKEN_BUDGET["episodic"]),
        "long_term_semantic": trim(long_term_semantic, TOKEN_BUDGET["long_term_semantic"]),
    }


def packed_context_text(packed: dict[str, list[dict[str, Any]]]) -> str:
    parts = [it["content"] for slot in ("short_term", "episodic", "long_term_semantic") for it in packed[slot]]
    return "\n".join(parts)


def split_memory(packed: dict[str, list[dict[str, Any]]], session_id: Any) -> dict[str, str]:
    """Current conversation vs other conversations (parity with Node splitMemory · agent-inject-contract).

    An item is this conversation's when its session_id is the current session; short_term without
    session_id is session-scoped by recall, so it counts too. Everything else = notes.
    """
    sid = session_id if isinstance(session_id, str) else ""
    conversation: list[str] = []
    notes: list[str] = []
    for slot in ("short_term", "episodic", "long_term_semantic"):
        for it in packed.get(slot) or []:
            item_sid = it.get("session_id")
            own = (sid != "" and item_sid == sid) if item_sid else slot == "short_term"
            (conversation if own else notes).append(it["content"])
    return {"conversation": "\n".join(conversation), "notes": "\n".join(notes)}


def _recall_items(res: Any) -> list[Any]:
    if not isinstance(res, dict):
        return []
    if isinstance(res.get("items"), list):
        return res["items"]
    payload = res.get("payload")
    if isinstance(payload, dict) and isinstance(payload.get("items"), list):
        return payload["items"]
    return []


async def _write_final_checkpoint(d: dict[str, Any], task: dict[str, Any], text: str) -> None:
    """agent_checkpoints final row (parity with Node); resume continues the run's seq. Never fails the turn."""
    store = d.get("checkpoints")
    writer = getattr(store, "write", None)
    if not callable(writer):
        return
    tenant_id = task["principal"]["tenant_id"]
    try:
        latest = None
        loader = getattr(store, "load_latest", None) or getattr(store, "loadLatest", None)
        if task.get("resume") and callable(loader):
            latest = await loader(tenant_id, task["run_id"])
        latest = latest if isinstance(latest, dict) else {}
        await writer(
            {
                "tenant_id": tenant_id,
                "run_id": task["run_id"],
                "session_id": task.get("session_id") or "",
                "principal_id": task["principal"]["id"],
                "seq": int(latest.get("seq") or 0) + 1,
                "parent_id": latest.get("id"),
                "kind": "final",
                "state": {"output_text": text or "", "agent": task["agent"], "version": task["version"]},
                "content_ref": None,
            }
        )
    except Exception as exc:
        print(f"agent-invoke: checkpoint write failed: {exc}", file=sys.stderr, flush=True)


def _skip_memory_capture(task: dict[str, Any], resolved: Any) -> bool:
    principal = task.get("principal") if isinstance(task.get("principal"), dict) else {}
    if principal.get("id") == "aura-eval":
        return True
    source = resolved.get("source") if isinstance(resolved, dict) and isinstance(resolved.get("source"), dict) else {}
    return source.get("ephemeral") is True


async def _publish_capture(
    d: dict[str, Any],
    task: dict[str, Any],
    answer: str,
    parts: list[dict[str, Any]] | None = None,
    resolved: Any = None,
) -> None:
    """Turn end → aura.tasks.memory.capture (parity with Node). Never fails the turn."""
    if _skip_memory_capture(task, resolved):
        return
    pub = d.get("publish_capture") or d.get("publishCapture")
    if not callable(pub):
        return
    inp = task.get("input") if isinstance(task.get("input"), dict) else {}
    text = inp.get("text") if isinstance(inp.get("text"), str) and inp.get("text") else (answer or "")
    messages = inp.get("messages") if isinstance(inp.get("messages"), list) else None
    recent_turns = []
    if text:
        recent_turns.append({"role": "user", "content": text})
    if (isinstance(answer, str) and answer) or parts:
        asst: dict[str, Any] = {"role": "assistant", "content": answer or ""}
        if parts:
            asst["parts"] = parts
        recent_turns.append(asst)
    if not (text or messages or recent_turns):
        return
    payload: dict[str, Any] = {"session_id": task.get("session_id"), "turn_id": f"turn:{task['run_id']}"}
    principal = task.get("principal") if isinstance(task.get("principal"), dict) else {}
    if isinstance(principal.get("id"), str) and principal["id"]:
        # recall scopes episodic/long_term/semantic by principal across sessions
        payload["principal_id"] = principal["id"]
    # Chat History catalog resumes this agent/version (memory_chat_sessions)
    for key, src in (("agent_name", "agent"), ("agent_version", "version")):
        if isinstance(task.get(src), str) and task[src]:
            payload[key] = task[src]
    if text:
        payload["text"] = text
    if recent_turns:
        payload["recent_turns"] = recent_turns
    if messages:
        payload["messages"] = messages
    try:
        await pub(
            {
                "id": f"capture:{task['run_id']}",
                "type": "memory.capture",
                "tenant_id": task["principal"]["tenant_id"],
                "payload": payload,
            }
        )
    except Exception:
        pass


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


KIND_SERVER, KIND_CLIENT = 2, 3
_tracer: Any = None
_span_nats: dict[str, Any] = {}


def _agent_tracer(nats_ready: dict[str, Any]) -> Any:
    """One tracer per pod, publishing over the pod's NATS connection."""
    global _tracer, _span_nats
    _span_nats = nats_ready  # the connection of this call: an older one may have been closed
    if _tracer is None and callable(nats_ready.get("publish_spans")):
        otel = _otel_trace()
        if otel is not None:
            _tracer = otel.Tracer(lambda *a: _span_nats["publish_spans"](*a), service="aura-agent-invoke")
    return _tracer


def _run_attributes(task: dict[str, Any]) -> dict[str, Any]:
    a = {
        "aura.tenant_id": task["principal"]["tenant_id"],
        "aura.run_id": task["run_id"],
        "aura.agent.name": task["agent"],
        "aura.agent.version": task["version"],
    }
    if isinstance(task.get("session_id"), str) and task["session_id"]:
        a["aura.session_id"] = a["session.id"] = task["session_id"]
    return a


async def _traced_tool(d: dict[str, Any], task: dict[str, Any], req: dict[str, Any], call) -> Any:
    """One TOOL span per MCP call; its traceparent rides the NATS request to mcp_invoke."""
    tracer = d.get("tracer")
    if tracer is None:
        return await call({"traceparent": d["traceparent"]} if d.get("traceparent") else {})
    span = tracer.start_span(
        f"tool {req.get('tool') or req.get('action') or 'mcp'}",
        parent=d.get("traceparent"),
        kind=KIND_CLIENT,
        attributes={
            **_run_attributes(task),
            "openinference.span.kind": "TOOL",
            "aura.mcp.server": req.get("server"),
            "aura.mcp.version": req.get("version"),
            "aura.mcp.tool": req.get("tool"),
        },
    )
    try:
        out = await call({"traceparent": span.traceparent()})
        if isinstance(out, dict) and out.get("ok") is False:
            span.set_error(out.get("error") or "tool_failed")
        else:
            span.set_ok()
        return out
    except BaseException as err:
        span.set_error(err)
        raise
    finally:
        span.end()


async def _until_cancelled(control: Any, turn: Any) -> Any:
    """Run the turn. Cancel ends it at once, also while it waits for the model, and is never a normal end."""
    running = asyncio.ensure_future(turn)
    if hasattr(control, "on_cancel"):
        control.on_cancel(running.cancel)
    try:
        out = await running
    except asyncio.CancelledError:
        here = asyncio.current_task()
        if getattr(control, "cancelled", False) and not (here and here.cancelling()):
            raise RunCancelled("cancelled") from None
        raise
    if getattr(control, "cancelled", False):
        raise RunCancelled("cancelled")
    return out


def _bind_mcp_runtime(mcp_tool, resolve, task: dict[str, Any], gate: ToolGate, d: dict[str, Any], *, control, started_at: float):
    """Inject principal + MCP server runtime (parity with Node handler).

    aura-nats-rpc-bridge routes aura.rpc.mcp.tool by req.runtime (default nodejs),
    so a python MCP bundle without it lands on the Node function → bundle_entry_missing.
    The same resolve response carries the approval policy (hitl-approval.md §4.1).
    """
    principal = task["principal"]

    def raise_if_cancelled() -> None:
        if getattr(control(), "cancelled", False):
            raise RunCancelled("cancelled")

    async def bound(req: dict[str, Any] | None = None) -> Any:
        raise_if_cancelled()
        r = dict(req or {})
        info = r.pop("_gate", None) or {}
        if not r.get("principal") or gate.enforce == "on":
            r["principal"] = principal
        # Judge the version that will really run: mcp_invoke's own default.
        if not r.get("version") and gate.enforce != "off":
            r["version"] = "1.0.0"
        rs = None
        if r.get("server") and callable(resolve) and (not r.get("runtime") or gate.enforce != "off"):
            try:
                rs = await resolve(
                    {
                        "tenant_id": principal["tenant_id"],
                        "kind": "mcp",
                        "name": r["server"],
                        "version": r.get("version") or "1",
                        "principal": principal,
                    }
                )
                if isinstance(rs, dict) and isinstance(rs.get("runtime"), str) and rs["runtime"]:
                    r["runtime"] = rs["runtime"]
            except Exception:
                pass  # keep bridge default runtime · the gate refuses when it is on
        from nats_deps import MCP_TIMEOUT_S
        from run_turn import mcp_call_failure, mcp_reply

        async def send(x: dict[str, Any]) -> Any:
            # Looking up the tool and asking for approval take time: look again right before it runs.
            raise_if_cancelled()
            left = started_at + TOOL_DEADLINE_S - time.monotonic()
            if left < MIN_TOOL_S:
                return {"ok": False, "error": "run_time_exceeded"}
            timeout_s = min(MCP_TIMEOUT_S, left)
            try:
                # Unwrap the mcp-invoke envelope once for list expansion, tool results and frames.
                return mcp_reply(await _traced_tool(d, task, x, lambda meta: mcp_tool(x, {**meta, "timeout_s": timeout_s})))
            except Exception as err:
                raise_if_cancelled()
                what = f"{x.get('server')} {x.get('tool') or x.get('action')}"
                print(f"agent-invoke: {what}: {type(err).__name__}: {err}", file=sys.stderr, flush=True)
                return mcp_call_failure(err)

        return await gate.run(r, info, rs, send)

    return bound


async def invoke_once(task: dict[str, Any], deps: dict[str, Any] | None = None) -> dict[str, Any]:
    """Agent span around one invocation (agent-observability-phoenix.md §2). LLM spans come from
    the LLM Gateway only; the turn gets this span's traceparent for its Gateway calls."""
    d = deps or {}
    tracer = d.get("tracer")
    if tracer is None or not validate_invoke_task(task).get("ok"):
        return await _invoke(task, d)
    span = tracer.start_span(
        "agent.invoke",
        parent=d.get("traceparent"),
        kind=KIND_SERVER,
        attributes={**_run_attributes(task), "openinference.span.kind": "AGENT"},
    )
    try:
        out = await _invoke(task, {**d, "traceparent": span.traceparent()})
        if isinstance(out, dict) and out.get("ok") is False:
            span.set_error(out.get("error") or "agent_error")
        else:
            span.set_ok()
        return out
    except BaseException as err:
        span.set_error(err)
        raise
    finally:
        span.end()
        await tracer.flush()


async def _invoke(task: dict[str, Any], deps: dict[str, Any] | None = None) -> dict[str, Any]:
    started_at = time.monotonic()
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

    raw_mcp = d.get("mcp_tool") or d.get("mcpTool")
    if callable(raw_mcp):
        gate = ToolGate(
            enforce=d.get("hitl_enforce"),
            task=task,
            cfg_tools=cfg.get("tools"),
            stream=stream,
            run_control=lambda: control,
            publish_stream=publish,
            publish_event=d.get("publish_event"),
            started_at=started_at,
        )
        bound = _bind_mcp_runtime(raw_mcp, resolve, task, gate, d, control=lambda: control, started_at=started_at)
        d = {**d, "mcp_tool": bound, "mcpTool": bound}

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
                await publish(task["run_id"], {"type": "error", "message": "cancelled", "code": "cancelled"})
            return {"type": "agent.invoke.error", "ok": False, "error": "cancelled"}

        memory_text = ""
        memory: dict[str, str] = {"conversation": "", "notes": ""}
        recall = d.get("recall")
        if callable(recall):
            inp = task.get("input") if isinstance(task.get("input"), dict) else {}
            try:
                recall_res = await recall(
                    {
                        "tenant_id": task["principal"]["tenant_id"],
                        "session_id": task.get("session_id"),
                        "query": inp.get("text") or "",
                        "principal": task["principal"],
                    }
                )
                packed = pack_recall_items(_recall_items(recall_res))
                memory_text = packed_context_text(packed)
                memory = split_memory(packed, task.get("session_id"))
            except Exception:
                memory_text = ""
                memory = {"conversation": "", "notes": ""}
            # Inject evidence on stream (lab E2E contract: mem:<packed text>) — non-text frame:
            # Gateway passes it as RAW; a 'token' frame would show mem:… in the Chat UI bubble.
            if stream and memory_text:
                await publish(task["run_id"], {"type": "memory.injected", "text": f"mem:{memory_text[:64]}"})

        from run_turn import history_messages

        # Chat UI sends prior turns as AG-UI messages (top-level; input.messages accepted too).
        task_inp = task.get("input") if isinstance(task.get("input"), dict) else {}
        history = history_messages(
            task.get("messages") if isinstance(task.get("messages"), list) else task_inp.get("messages"),
            task_inp.get("text") if isinstance(task_inp.get("text"), str) else "",
        )

        source = resolved.get("source") if isinstance(resolved, dict) else {}
        mcp_tool = d.get("mcp_tool") or d.get("mcpTool")
        from a2a_client import a2a_run_turn, is_a2a_entrypoint

        if is_a2a_entrypoint((source or {}).get("entrypoint")):
            a2a_prior = None
            checkpoints = d.get("checkpoints")
            loader = None
            if checkpoints is not None:
                loader = getattr(checkpoints, "load_latest_a2a_by_session", None) or getattr(
                    checkpoints, "loadLatestA2aBySession", None
                )
            if callable(loader) and task.get("session_id"):
                try:
                    a2a_prior = await loader(
                        task["principal"]["tenant_id"],
                        task.get("session_id"),
                        task["agent"],
                        task["principal"]["id"],
                    )
                except Exception:
                    a2a_prior = None
            turn = await a2a_run_turn(
                {
                    "run_id": task["run_id"],
                    "agent": task["agent"],
                    "version": task["version"],
                    "session_id": task.get("session_id"),
                    "input": task.get("input") or {},
                    "cfg": cfg,
                    "secrets_ref": resolved.get("secrets_ref") if isinstance(resolved, dict) else None,
                    "secret_refs": resolved.get("secret_refs") if isinstance(resolved, dict) else None,
                    "resolve_secrets": d.get("resolve_secrets") or d.get("resolveSecrets"),
                    "a2a_prior": a2a_prior,
                    "stream": stream,
                    "publish_stream": publish,
                    "run_control": control,
                    "a2a_transport": d.get("a2a_transport"),
                }
            )
            # It stops the remote task itself (a2a_client).
            if getattr(control, "cancelled", False):
                raise RunCancelled("cancelled")
            writer = getattr(checkpoints, "write", None) if checkpoints is not None else None
            if callable(writer):
                try:
                    await writer(
                        {
                            "tenant_id": task["principal"]["tenant_id"],
                            "run_id": task["run_id"],
                            "session_id": task.get("session_id") or "",
                            "principal_id": task["principal"]["id"],
                            "seq": 1,
                            "parent_id": None,
                            "kind": "final",
                            "state": {
                                "output_text": turn.get("text") or "",
                                "agent": task["agent"],
                                "version": task["version"],
                                "a2a": turn.get("a2a"),
                            },
                            "content_ref": None,
                        }
                    )
                except Exception:
                    pass
            await _finish_stream(
                stream=stream, publish=publish, seen=seen, run_id=task["run_id"], task=task, turn=turn
            )
            await _publish_capture(d, task, turn["text"], seen["transcript"].snapshot(), resolved)
            return _done_body(task, turn["text"])

        from bundle_turn import open_agent_turn

        clock = turn_time(task)
        bundled = await open_agent_turn(
            resolved if isinstance(resolved, dict) else None,
            d,
            task["principal"]["tenant_id"],
        )

        if callable(bundled):
            turn = await _until_cancelled(control, bundled(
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
                    "memory_text": memory_text,
                    "memoryText": memory_text,
                    "memory": memory,
                    **clock,
                    "history": history,
                }
            ))
            text = (turn or {}).get("text") if isinstance(turn, dict) else ""
            await _finish_stream(
                stream=stream,
                publish=publish,
                seen=seen,
                run_id=task["run_id"],
                task=task,
                turn=turn if isinstance(turn, dict) else None,
            )
            await _write_final_checkpoint(d, task, text or "")
            await _publish_capture(d, task, text or "", seen["transcript"].snapshot(), resolved)
            return _done_body(task, text or "")

        run_turn = d.get("run_turn")
        if callable(run_turn):
            result = await _until_cancelled(control, run_turn(
                task, {**d, "publish_stream": publish, "run_control": control, "memory_text": memory_text, "memory": memory, **clock, "history": history}
            ))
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
                await _write_final_checkpoint(d, task, text)
                await _publish_capture(d, task, text, seen["transcript"].snapshot(), resolved)
                return result

        from run_turn import run_agent_turn

        turn_opts: dict[str, Any] = {}
        if callable(d.get("create_agent")):
            turn_opts["create_agent"] = d["create_agent"]
        if d.get("chat_model") is not None:
            turn_opts["chat_model"] = d["chat_model"]
        turn = await _until_cancelled(control, run_agent_turn(
            {
                "run_id": task["run_id"],
                "agent": task["agent"],
                "version": task["version"],
                "session_id": task.get("session_id"),
                "input": task.get("input") or {},
                "principal": task["principal"],
                "cfg": cfg,
                "source": source or {},
                "stream": stream,
                "publish_stream": publish,
                "mcp_tool": mcp_tool,
                "resolve": resolve,
                "traceparent": d.get("traceparent"),
                "capture_content": isinstance(resolved, dict) and resolved.get("capture_content") is True,
                "depth": 1,
                "agent_stack": [],
                "memory_text": memory_text,
                "memory": memory,
                **clock,
                "history": history,
                "llm_gateway_base_url": resolve_llm_gateway_base_url(d),
                "llm_transport": d.get("llm_transport"),
                "route_pin": d.get("route_pin"),
                "run_control": control,
                "a2a_transport": d.get("a2a_transport"),
            },
            turn_opts,
        ))
        text = (turn or {}).get("text") if isinstance(turn, dict) else ""
        await _finish_stream(
            stream=stream,
            publish=publish,
            seen=seen,
            run_id=task["run_id"],
            task=task,
            turn=turn if isinstance(turn, dict) else None,
        )
        await _write_final_checkpoint(d, task, text or "")
        await _publish_capture(d, task, text or "", seen["transcript"].snapshot(), resolved)
        return _done_body(task, text or "")
    except Exception as err:
        # Whatever the cancel surfaced as, it is the reason.
        code = "cancelled" if isinstance(err, RunCancelled) or getattr(control, "cancelled", False) else run_error_code(err)
        if code != "cancelled":
            log_run_error(task["run_id"], err)
        if stream:
            try:
                await publish(task["run_id"], {"type": "error", "message": code, "code": code})
            except Exception as exc:  # the answer to the bridge still carries the reason
                print(f"agent-invoke: run {task['run_id']}: error frame not sent: {exc}", file=sys.stderr, flush=True)
        return {"type": "agent.invoke.error", "ok": False, "error": code}
    finally:
        await _stop_control()


def _json_response(out: dict[str, Any]) -> Response:
    return Response(content=json.dumps(out), media_type="application/json", status_code=200)


async def main(request: Request, deps: dict[str, Any] | None = None) -> Response:
    """Fission python-fastapi-env entry — JSON body → invoke_once → JSON Response."""
    try:
        task = await request.json()
    except Exception:
        task = {}
    if not isinstance(task, dict):
        task = {}
    d = dict(deps or {})
    d.setdefault("traceparent", request.headers.get("x-aura-traceparent") or request.headers.get("traceparent"))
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
            if not callable(d.get("publish_capture")):
                d["publish_capture"] = nats_ready.get("publish_capture")
            if not callable(d.get("publish_event")):
                d["publish_event"] = nats_ready.get("publish_event")
            if d.get("tracer") is None:
                d["tracer"] = _agent_tracer(nats_ready)
        except Exception as exc:
            print(f"agent-invoke: NATS unavailable: {exc}", file=sys.stderr, flush=True)
            if not isinstance(exc, ImportError):
                # Going on without NATS would run without the agent's settings and answer the user with nothing.
                return _json_response({"type": "agent.invoke.error", "ok": False, "error": "nats_unavailable"})
    if not callable(d.get("publish_stream")) and callable(d.get("publishStream")):
        d["publish_stream"] = d["publishStream"]
    if not callable(d.get("mcp_tool")) and callable(d.get("mcpTool")):
        d["mcp_tool"] = d["mcpTool"]
    if "llm_gateway_base_url" not in d and "llmGatewayBaseUrl" not in d:
        d["llm_gateway_base_url"] = (
            os.environ.get("AURA_LLM_GATEWAY_URL") or DEFAULT_LLM_GATEWAY_URL
        )
    if "checkpoints" not in d:
        try:
            from checkpoints import create_checkpoint_store, create_pooler_query, resolve_checkpoint_dsn

            dsn = resolve_checkpoint_dsn()
            if dsn:
                q = await create_pooler_query(dsn)
                d["checkpoints"] = create_checkpoint_store(q, getattr(q, "with_transaction", None))
        except Exception as exc:
            print(f"agent-invoke: checkpoints unavailable: {exc}", file=sys.stderr, flush=True)
    out = await invoke_once(task, d)
    return _json_response(out)
