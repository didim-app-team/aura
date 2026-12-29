"""create_agent turn parity with nodejs/run-turn-create-agent.js.

cfg.system_prompt / tools allowlist / sub_agents. Injectable create_agent.
"""

from __future__ import annotations

import asyncio
import json
import sys
from typing import Any, Awaitable, Callable

from a2a_client import a2a_run_turn, is_a2a_entrypoint
from answer_sources import SOURCES_EVENT, SOURCES_PROMPT, SourceCollector, strip_history_markers
from tool_gate import RunCancelled, tightened
from turn_time import date_table, format_turn_time

MAX_AGENT_DEPTH = 2
# Conversation history sent to the LLM (DESIGN «대화 이력» · parity with nodejs).
HISTORY_MAX_MESSAGES = 12
HISTORY_MAX_CHARS = 6000
HISTORY_MAX_MESSAGE_CHARS = 2000


def _message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            str(p.get("text") or "") for p in content if isinstance(p, dict) and isinstance(p.get("text"), str)
        )
    return ""


def history_messages(raw: Any, current_text: str) -> list[dict[str, str]]:
    """Prior user/assistant text turns (AG-UI messages) → bounded LLM history.

    Drops a trailing user message equal to the current input (AG-UI threads include it).
    Keeps the most recent turns within message-count and character caps.
    """
    if not isinstance(raw, list):
        return []
    msgs: list[dict[str, str]] = []
    for m in raw:
        if not isinstance(m, dict) or m.get("role") not in ("user", "assistant"):
            continue
        text = _message_text(m.get("content")).strip()
        if text:
            msgs.append({"role": m["role"], "content": text[:HISTORY_MAX_MESSAGE_CHARS]})
    cur = (current_text or "").strip()
    if msgs and msgs[-1]["role"] == "user" and msgs[-1]["content"] == cur[:HISTORY_MAX_MESSAGE_CHARS]:
        msgs.pop()
    msgs = msgs[-HISTORY_MAX_MESSAGES:]
    out: list[dict[str, str]] = []
    total = 0
    for m in reversed(msgs):
        total += len(m["content"])
        if total > HISTORY_MAX_CHARS:
            break
        out.append(m)
    out.reverse()
    return out


def agent_key(name: str, version: str) -> str:
    return f"{name}@{version}"


def with_agent(frame: dict[str, Any], agent_name: str | None) -> dict[str, Any]:
    if not agent_name:
        return frame
    if frame.get("type") in ("token", "tool.started", "tool.finished"):
        return {**frame, "agent": agent_name}
    return frame


def _allowlisted(spec: Any) -> bool:
    return (
        isinstance(spec, dict)
        and isinstance(spec.get("server"), str)
        and spec["server"]
        and isinstance(spec.get("name"), str)
        and spec["name"]
        and isinstance(spec.get("version"), str)
        and spec["version"]
    )


TOOL_RESULT_MAX_CHARS = 4000


def _server_only(spec: Any) -> bool:
    return (
        isinstance(spec, dict)
        and isinstance(spec.get("server"), str)
        and bool(spec["server"])
        and isinstance(spec.get("version"), str)
        and bool(spec["version"])
        and spec.get("name") in (None, "")
    )


async def expand_server_tools(mcp_tool, principal, allowlist):
    """cfg.tools may name a whole MCP server ({server, version} without name):
    expand it to one entry per tool via aura.rpc.mcp.tool action=list.
    A server whose list fails contributes no tools and is named in the second value (the turn still runs)."""
    if not isinstance(allowlist, list) or not any(_server_only(s) for s in allowlist):
        return allowlist, []
    failed: set[str] = set()

    async def expand(spec: Any) -> list[Any]:
        if not _server_only(spec):
            return [spec]
        overlay_id = spec.get("overlay_id") if isinstance(spec.get("overlay_id"), str) and spec["overlay_id"] else None
        try:
            list_req: dict[str, Any] = {
                "action": "list",
                "server": spec["server"],
                "version": spec["version"],
                "principal": principal,
            }
            if overlay_id:
                list_req["overlay_id"] = overlay_id
            listed = await mcp_tool(list_req)
        except RunCancelled:
            raise
        except Exception:
            listed = None
        tools = listed.get("tools") if isinstance(listed, dict) and listed.get("ok") is not False else None
        if not isinstance(tools, list):
            why = (listed.get("error") if isinstance(listed, dict) else None) or "no answer"
            print(f"agent-invoke: tools of {spec['server']}@{spec['version']} not loaded: {why}", file=sys.stderr, flush=True)
            failed.add(spec["server"])
            return []
        out: list[Any] = []
        for t in tools:
            if not isinstance(t, dict) or not isinstance(t.get("name"), str) or not t["name"]:
                continue
            entry: dict[str, Any] = {"server": spec["server"], "version": spec["version"], "name": t["name"]}
            if overlay_id:
                entry["overlay_id"] = overlay_id
            if isinstance(t.get("description"), str) and t["description"]:
                entry["description"] = t["description"]
            if _json_object_schema(t.get("inputSchema")):
                entry["schema"] = t["inputSchema"]
            out.append(entry)
        return out

    # Side by side: one slow server must not use up the time of the others.
    expanded = await asyncio.gather(*(expand(s) for s in allowlist))
    # In cfg order, whichever answered first.
    names = [s["server"] for s in allowlist if isinstance(s, dict) and s.get("server") in failed]
    return [e for part in expanded for e in part], list(dict.fromkeys(names))


PROMPT_TOOL_NAMES_MAX = 30


def compose_system_prompt(
    base_prompt: Any,
    tool_names: Any,
    memory: Any,
    has_history: bool = False,
    unavailable: Any = None,
    now: str | None = None,
    timezone: str | None = None,
    sources: bool = False,
) -> str:
    """cfg prompt + [Tools] awareness + memory + [Current time] (parity with Node composeSystemPrompt).

    memory = {"conversation", "notes"} or a plain string (= notes, legacy). Notes from other
    conversations are lowest priority and never limit tools; this conversation's earlier turns are
    added only without chat history (history already carries them). The current conversation wins.
    now/timezone = turn_time() (no `now` = no time block).
    """
    parts = [base_prompt if isinstance(base_prompt, str) and base_prompt else "You are an Aura agent."]
    names = [n for n in (tool_names or []) if isinstance(n, str) and n]
    if names:
        shown = ", ".join(names[:PROMPT_TOOL_NAMES_MAX])
        more = f", … (+{len(names) - PROMPT_TOOL_NAMES_MAX})" if len(names) > PROMPT_TOOL_NAMES_MAX else ""
        parts.append(
            f"[Tools]\nYou are connected to these tools: {shown}{more}.\n"
            "Always use them to look up or change the user's data before answering. "
            'Never answer that you have "no access" or "no permission" to something these tools cover. '
            "If a tool call fails, report its error as is."
        )
    if unavailable:
        parts.append(
            f"[Unavailable tools]\nThe tools of these servers could not be loaded for this answer: {', '.join(unavailable)}.\n"
            "You cannot use them now. If the request needs them, tell the user plainly that they are unavailable right now. "
            "Never guess or make up what they would have returned, and never say that such an action was done."
        )
    if sources:
        parts.append(SOURCES_PROMPT)
    m = memory if isinstance(memory, dict) else {"notes": memory}
    notes = str(m.get("notes")) if m.get("notes") else ""
    conversation = str(m.get("conversation")) if m.get("conversation") and not has_history else ""
    if notes:
        parts.append(
            "[Notes from other conversations]\nNotes from the user's other, earlier conversations. "
            "They may be outdated or wrong and matter less than the current conversation. "
            "Use them only for lasting facts about the user and their preferences. "
            "If they conflict with the current conversation, follow the current conversation. "
            'Words like "that file" or "it" refer to the current conversation, not to these notes. '
            "Do not bring up topics from these notes unless the user asks. "
            "What you can do now is decided by the connected tools, not by these notes.\n" + notes
        )
    if conversation:
        parts.append(
            "[This conversation so far]\nEarlier turns of the current conversation (summarized). "
            "This is the context the user is talking about now.\n" + conversation
        )
    # Last: it changes every minute, so everything before it stays reusable for the provider's prefix cache.
    if now and timezone:
        parts.append(
            f"[Current time]\n{format_turn_time(now, timezone)}\n{date_table(now, timezone)}\n"
            'Use this for "today", "tomorrow", "this week" and the like, and give times to tools with this UTC offset, not Z. Never guess the date.'
        )
    return "\n\n".join(parts)


def _tool_name(t: Any) -> str | None:
    n = t.get("name") if isinstance(t, dict) else getattr(t, "name", None)
    return n if isinstance(n, str) and n else None


def _default_read_ref(tenant_id: str):
    """Attachment reader: object store, caller's tenant refs/ only (tests inject ctx.read_attachment)."""

    async def read(uri: str) -> bytes:
        from bundle_turn import _load_store

        get_object, _ = _load_store()
        return await get_object.get_ref_object(uri, {"tenant_id": tenant_id})

    return read


def cfg_temperature(cfg: dict[str, Any]) -> float | None:
    """cfg.temperature as a number in [0, 2], else None (provider default)."""
    t = cfg.get("temperature")
    if isinstance(t, bool) or not isinstance(t, (int, float)):
        return None
    if t != t or t < 0 or t > 2:
        return None
    return float(t)


def tool_result_content(out: Any) -> str:
    """MCP output → AG-UI TOOL_CALL_RESULT content (string, capped)."""
    if isinstance(out, str):
        text = out
    else:
        text = __import__("json").dumps(out, ensure_ascii=False, default=str)
    if len(text) > TOOL_RESULT_MAX_CHARS:
        return text[:TOOL_RESULT_MAX_CHARS] + "…"
    return text


def mcp_reply(out: Any) -> Any:
    """aura.rpc.mcp.tool reply → what the agent works with (parity with Node mcpReply).

    mcp-invoke answers `mcp.tool.done {tools|result}` (RPC), `mcp.invoke.done {payload}` or
    `*.error {error, inputs?}`; without an answer from it, the reply is the bridge's or the Fission router's.
    done → payload · any failure → {ok: False, error, inputs?, result?} · anything else unchanged.
    A tool may also fail inside a successful reply: result.ok is False, or MCP's own result.isError.
    """
    if not isinstance(out, dict):
        return out
    if not out.get("type") and isinstance(out.get("component"), str) and isinstance(out.get("reason"), str):
        return {"ok": False, "error": "tool_unavailable"}
    body = out.get("payload") if isinstance(out.get("payload"), dict) else None
    result = (body or out).get("result")
    result = result if isinstance(result, dict) else None
    result_failed = result is not None and (result.get("ok") is False or result.get("isError") is True)
    failed = (
        str(out.get("type") or "").endswith(".error")
        or out.get("ok") is False
        or (body is not None and body.get("ok") is False and body.get("error"))
        or result_failed
    )
    if failed:
        error = next((o["error"] for o in (out, body, result) if o and o.get("error")), "tool_error")
        reply: dict[str, Any] = {
            "ok": False,
            "error": error if isinstance(error, str) else json.dumps(error, ensure_ascii=False, default=str),
        }
        inputs = out.get("inputs") or (body or {}).get("inputs")
        if isinstance(inputs, list):
            reply["inputs"] = inputs
        if result_failed:
            reply["result"] = result
        return reply
    if out.get("type") == "mcp.invoke.done" and body is not None:
        return body
    return out


def mcp_call_failure(err: Exception) -> dict[str, Any]:
    """No reply at all: the same shape as a refused call, so that the run goes on and the model hears of it."""
    if isinstance(err, TimeoutError):  # nats.errors.TimeoutError is one
        return {"ok": False, "error": "tool_timeout"}
    if type(err).__name__ == "NoRespondersError":
        return {"ok": False, "error": "tool_unavailable"}
    return {"ok": False, "error": "tool_call_failed"}


def _not_approved(tool: str, out: dict[str, Any]) -> str:
    """The user's answer to an approval request (hitl-approval.md §4.3), not a fault: told as an error, the model
    apologises for a failure or answers from memory. Wording was measured; Node parity: notApproved."""
    declined = out["error"] == "rejected_by_human"
    what = "they declined it" if declined else "none came in time"
    why = "they declined it" if declined else "it was not approved in time"
    more = ". If they left a comment, act on it" if declined and out.get("comment") else ", and that they can ask again"
    return (
        f'TOOL CALL NOT RUN: "{tool}" needs the user\'s approval and {what}, so there is no result and nothing changed. '
        f"Start your answer by telling the user that it was not done because {why}{more}. "
        "This is not an error. Do not answer the request from memory and do not make up data."
    )


def tool_output_for_model(tool: str, out: Any) -> str:
    """Tool output as the model reads it. A failure starts with a sentence: small models read {"ok": false} as data."""
    if isinstance(out, str):
        return out
    text = json.dumps(out)
    if not isinstance(out, dict) or out.get("ok") is not False:
        return text
    if out.get("error") in ("rejected_by_human", "hitl_timeout"):
        return f"{_not_approved(tool, out)}\n{text}"
    unsure = (
        "It may still have been carried out, so tell the user to check before trying again. "
        if out.get("error") == "tool_timeout"
        else ""
    )
    return (
        f'TOOL CALL FAILED: "{tool}" returned an error ({out.get("error") or "tool_error"}), not a result. {unsure}'
        f"Tell the user that it failed and why. Do not say it worked, and do not make up its data.\n{text}"
    )


def _json_object_schema(s: Any) -> dict[str, Any] | None:
    """tools/list inputSchema usable as a tool args schema (JSON Schema object)."""
    return s if isinstance(s, dict) and s.get("type") == "object" else None


def tool_call_frames(tool: Any, server: Any, args: Any):
    """tool.started frame + finished(out) builder sharing one tool_call_id (AG-UI pairing)."""
    import uuid

    call_id = f"call-{uuid.uuid4().hex[:16]}"
    started = {
        "type": "tool.started",
        "tool": tool,
        "server": server,
        "tool_call_id": call_id,
        "args": args if args is not None else {},
    }

    def finished(out: Any) -> dict[str, Any]:
        frame = {
            "type": "tool.finished",
            "tool": tool,
            "server": server,
            "tool_call_id": call_id,
            "result": tool_result_content(out),
        }
        if isinstance(out, dict) and out.get("ok") is False:
            frame["error"] = str(out.get("error") or "tool_error")
        return frame

    return started, finished


def _bind_mcp_plain(mcp_tool, principal, publish, run_id, stream, spec, sources=None) -> dict[str, Any]:
    tool = spec["name"]
    server = spec["server"]
    version = spec["version"]

    async def invoke(inp: Any = None) -> Any:
        src = inp if isinstance(inp, dict) else {}
        call_tool = src.get("tool") or src.get("name") or tool
        call_server = src.get("server") or server
        call_version = src.get("version") or version
        args = src.get("arguments") if isinstance(src.get("arguments"), dict) else src
        started, finished = tool_call_frames(call_tool, call_server, args)
        if stream and publish:
            await publish(run_id, started)
        if callable(mcp_tool):
            call_overlay = (inp.get("overlay_id") if isinstance(inp, dict) else None) or spec.get("overlay_id")
            call_req: dict[str, Any] = {
                "action": "call",
                "server": call_server,
                "version": call_version,
                "tool": call_tool,
                "arguments": args,
                "principal": principal,
                "_gate": {"tool_call_id": started["tool_call_id"]},
            }
            if isinstance(call_overlay, str) and call_overlay:
                call_req["overlay_id"] = call_overlay
            out = await mcp_tool(call_req)
        else:
            out = {"ok": False, "error": "mcp_tool_required"}
        if stream and publish:
            await publish(run_id, finished(out))
        if sources is not None:
            sources.record(call_tool, out)
        return out

    return {
        "_aura_plain_mcp": True,
        "name": tool,
        "description": spec.get("description") or f"MCP {server}@{version} {tool}",
        "invoke": invoke,
    }


def _mcp_tool_schema(spec: dict[str, Any]):
    # Server-level refs carry the MCP's own inputSchema (tools/list) — pass it to the model as-is.
    listed = _json_object_schema(spec.get("schema"))
    if listed:
        return listed

    from pydantic import BaseModel, Field

    name = spec.get("name")
    if name == "weather":

        class WeatherArgs(BaseModel):
            latitude: float = Field(description="Latitude")
            longitude: float = Field(description="Longitude")
            forecast_days: int | None = Field(default=None, ge=1, le=16)
            timezone: str | None = None

        return WeatherArgs
    if name == "naver_search":

        class NaverArgs(BaseModel):
            query: str = Field(description="Search query")
            display: int | None = Field(default=None, ge=1, le=100)
            start: int | None = Field(default=None, ge=1)
            sort: str | None = None

        return NaverArgs

    class Passthrough(BaseModel):
        class Config:
            extra = "allow"

    return Passthrough


def _bind_mcp_lc(mcp_tool, principal, publish, run_id, stream, spec, sources=None):
    from langchain_core.tools import StructuredTool

    tool_name = spec["name"]
    server = spec["server"]
    version = spec["version"]
    overlay_id = spec.get("overlay_id") if isinstance(spec.get("overlay_id"), str) and spec["overlay_id"] else None
    description = spec.get("description") or f"MCP {server}@{version} {tool_name}"

    async def _run(**kwargs: Any) -> str:
        args = kwargs if isinstance(kwargs, dict) else {}
        started, finished = tool_call_frames(tool_name, server, args)
        if stream and publish:
            await publish(run_id, started)
        if callable(mcp_tool):
            call_req: dict[str, Any] = {
                "action": "call",
                "server": server,
                "version": version,
                "tool": tool_name,
                "arguments": args,
                "principal": principal,
                "_gate": {"tool_call_id": started["tool_call_id"], "schema": _json_object_schema(spec.get("schema"))},
            }
            if overlay_id:
                call_req["overlay_id"] = overlay_id
            out = await mcp_tool(call_req)
        else:
            out = {"ok": False, "error": "mcp_tool_required"}
        if stream and publish:
            await publish(run_id, finished(out))
        # From the full result; only the model gets the numbers.
        numbers = sources.record(tool_name, out) if sources is not None else ""
        return tool_output_for_model(tool_name, out) + numbers

    return StructuredTool.from_function(
        coroutine=_run,
        name=tool_name,
        description=description,
        args_schema=_mcp_tool_schema(spec),
    )


def wrap_mcp_tools(
    mcp_tool,
    principal,
    publish,
    run_id,
    stream,
    allowlist,
    *,
    prefer_lc: bool = True,
    sources: SourceCollector | None = None,
) -> list[Any]:
    # Legacy: no cfg.tools → plain mcp_tool so input.tool can override server/name/version.
    if not isinstance(allowlist, list):
        if not callable(mcp_tool):
            return []
        return [
            _bind_mcp_plain(
                mcp_tool,
                principal,
                publish,
                run_id,
                stream,
                {
                    "name": "mcp_tool",
                    "server": "default",
                    "version": "1.0.0",
                    "description": "Call an MCP tool via aura.rpc.mcp.tool",
                },
            )
        ]
    specs = [spec for spec in allowlist if _allowlisted(spec)]
    if not specs:
        return []
    if prefer_lc:
        try:
            return [
                _bind_mcp_lc(mcp_tool, principal, publish, run_id, stream, spec, sources)
                for spec in specs
            ]
        except Exception:
            pass
    return [
        _bind_mcp_plain(mcp_tool, principal, publish, run_id, stream, spec, sources) for spec in specs
    ]


def match_input_tool(tools: list[Any], tool_req: Any) -> Any | None:
    if not isinstance(tool_req, dict) or not tools:
        return None
    first = tools[0]
    first_name = first.get("name") if isinstance(first, dict) else getattr(first, "name", None)
    if len(tools) == 1 and first_name == "mcp_tool":
        return first
    name = tool_req.get("name") or tool_req.get("tool")
    for tool in tools:
        tname = tool.get("name") if isinstance(tool, dict) else getattr(tool, "name", None)
        if tname == name:
            return tool
    return None


async def _invoke_matched_tool(matched: Any, tool_req: dict[str, Any]) -> Any:
    if matched is None:
        return None
    args = tool_req.get("arguments") if isinstance(tool_req.get("arguments"), dict) else tool_req
    if isinstance(matched, dict) and callable(matched.get("invoke")):
        return await matched["invoke"](
            {
                "tool": tool_req.get("name") or tool_req.get("tool"),
                "server": tool_req.get("server") or "default",
                "version": tool_req.get("version") or "1.0.0",
                "arguments": args if isinstance(args, dict) else {},
            }
        )
    invoke = getattr(matched, "ainvoke", None) or getattr(matched, "invoke", None)
    if callable(invoke):
        result = invoke(args if isinstance(args, dict) else {})
        if isinstance(result, Awaitable):
            return await result
        return result
    return None


def _fail(message: str, status: int) -> Exception:
    err = RuntimeError(message)
    setattr(err, "status", status)
    return err


def sub_agent_tools(ctx: dict[str, Any], stack: list[str], depth: int, opts: dict[str, Any]) -> list[dict[str, Any]]:
    cfg = ctx.get("cfg") if isinstance(ctx.get("cfg"), dict) else {}
    specs = cfg.get("sub_agents") if isinstance(cfg.get("sub_agents"), list) else []
    if depth >= MAX_AGENT_DEPTH:
        return []
    out = []
    for spec in specs:
        if not (
            isinstance(spec, dict)
            and isinstance(spec.get("name"), str)
            and spec["name"]
            and isinstance(spec.get("version"), str)
            and spec["version"]
        ):
            continue
        name = spec["name"]
        version = spec["version"]

        async def invoke(inp: Any = None, spec_name=name, spec_version=version) -> Any:
            child_key = agent_key(spec_name, spec_version)
            if child_key in stack:
                raise _fail("agent_cycle", 400)
            if depth + 1 > MAX_AGENT_DEPTH:
                raise _fail("agent_depth_exceeded", 400)
            resolve = ctx.get("resolve")
            if not callable(resolve):
                raise _fail("resolve_rpc_required", 500)
            principal = ctx.get("principal")
            resolved = await resolve(
                {
                    "tenant_id": principal.get("tenant_id") if isinstance(principal, dict) else None,
                    "kind": "agent",
                    "name": spec_name,
                    "version": spec_version,
                    "principal": principal,
                }
            )
            if not isinstance(resolved, dict) or resolved.get("type") == "control.resolve.error":
                raise _fail("sub_agent_not_active", 404)
            text = ""
            if isinstance(inp, str):
                text = inp
            elif isinstance(inp, dict):
                text = str(inp.get("text") or inp.get("task") or inp.get("query") or "")
            source = resolved.get("source") if isinstance(resolved.get("source"), dict) else {}
            if is_a2a_entrypoint(source.get("entrypoint")):
                return await a2a_run_turn(
                    {
                        "run_id": ctx.get("run_id"),
                        "agent": spec_name,
                        "version": spec_version,
                        "session_id": ctx.get("session_id"),
                        "input": {"text": text},
                        "cfg": resolved.get("cfg") or {},
                        "secrets_ref": resolved.get("secrets_ref"),
                        "secret_refs": resolved.get("secret_refs"),
                        "resolve_secrets": ctx.get("resolve_secrets") or ctx.get("resolveSecrets"),
                        "stream": ctx.get("stream"),
                        "publish_stream": ctx.get("publish_stream"),
                        "run_control": ctx.get("run_control"),
                        "a2a_transport": ctx.get("a2a_transport"),
                    }
                )
            child = {
                "run_id": ctx.get("run_id"),
                "agent": spec_name,
                "version": spec_version,
                "session_id": ctx.get("session_id"),
                "input": {"text": text},
                "principal": principal,
                "cfg": resolved.get("cfg") or {},
                "secrets_ref": resolved.get("secrets_ref"),
                "memory_text": ctx.get("memory_text") or "",
                "memory": ctx.get("memory"),
                "now": ctx.get("now"),
                "timezone": ctx.get("timezone"),
                "stream": ctx.get("stream"),
                "publish_stream": ctx.get("publish_stream"),
                "mcp_tool": ctx.get("mcp_tool"),
                "resolve": resolve,
                "depth": depth + 1,
                "agent_stack": list(stack),
            }
            return await run_agent_turn(child, opts)

        out.append(
            {
                "name": f"subagent_{name}",
                "description": spec.get("description") or name,
                "invoke": invoke,
            }
        )
    return out


async def run_agent_turn(ctx: dict[str, Any], opts: dict[str, Any] | None = None) -> dict[str, Any]:
    o = opts or {}
    depth = int(ctx.get("depth") or 1)
    if depth > MAX_AGENT_DEPTH:
        raise _fail("agent_depth_exceeded", 400)
    stack = list(ctx.get("agent_stack") or [])
    agent = ctx.get("agent")
    version = ctx.get("version")
    if agent and version and agent_key(str(agent), str(version)) in stack:
        raise _fail("agent_cycle", 400)
    if agent and version:
        stack.append(agent_key(str(agent), str(version)))

    stream = ctx.get("stream") is not False
    raw_publish = ctx.get("publish_stream")
    agent_name = agent if isinstance(agent, str) else None

    async def publish(run_id, frame):
        if not callable(raw_publish):
            return None
        return await raw_publish(run_id, with_agent(frame, agent_name))

    cfg = ctx.get("cfg") if isinstance(ctx.get("cfg"), dict) else {}
    raw_mcp = ctx.get("mcp_tool")

    async def gated_mcp(req: dict[str, Any]) -> Any:
        # For the approval gate in the handler: which agent asks, and what its own cfg adds (hitl-approval.md §3.5).
        info = {**(req.get("_gate") or {}), "agent": agent_name, "approval_required": tightened(cfg.get("tools"), req)}
        return await raw_mcp({**req, "_gate": info})

    mcp_tool = gated_mcp if callable(raw_mcp) else raw_mcp
    allowlist, unavailable = await expand_server_tools(
        mcp_tool,
        ctx.get("principal"),
        cfg.get("tools") if isinstance(cfg.get("tools"), list) else None,
    )
    if unavailable and stream:
        await publish(ctx.get("run_id"), {"type": "CUSTOM", "name": "tools.unavailable", "value": {"servers": unavailable}})
    create_agent_injected = "create_agent" in o or "create_agent" in ctx
    create_agent = o.get("create_agent", ctx.get("create_agent"))
    if create_agent is None:
        create_agent = _try_load_create_agent()
    # Injectable test doubles expect plain dict tools; live LangChain needs StructuredTool.
    # Sources belong to the root answer only (chat-answer-sources.md).
    sources = (
        SourceCollector([s["name"] for s in (allowlist if isinstance(allowlist, list) else []) if _allowlisted(s)], unavailable)
        if depth == 1 and stream
        else None
    )
    cite = sources is not None and sources.enabled
    tools = wrap_mcp_tools(
        mcp_tool,
        ctx.get("principal"),
        publish,
        ctx.get("run_id"),
        stream,
        allowlist,
        prefer_lc=not create_agent_injected,
        sources=sources,
    ) + sub_agent_tools(ctx, stack, depth, o)
    prior = ctx.get("history") if isinstance(ctx.get("history"), list) else []
    system_prompt = compose_system_prompt(
        cfg.get("system_prompt"),
        [n for n in (_tool_name(t) for t in tools) if n],
        ctx.get("memory") or ctx.get("memory_text") or "",
        has_history=len(prior) > 0,
        unavailable=unavailable,
        now=ctx.get("now"),
        timezone=ctx.get("timezone"),
        sources=cite,
    )

    chat_model = o.get("chat_model", ctx.get("chat_model"))
    gateway_url = ctx.get("llm_gateway_base_url")
    if chat_model is None and isinstance(gateway_url, str) and gateway_url:
        from llm_gateway_model import assert_function_llm_egress, create_gateway_chat_model

        assert_function_llm_egress(gateway_url)
        principal = ctx.get("principal") if isinstance(ctx.get("principal"), dict) else {}
        chat_model = create_gateway_chat_model(
            base_url=gateway_url,
            tenant_id=str(principal.get("tenant_id") or ""),
            model=cfg.get("model") or "aura-default",
            transport=ctx.get("llm_transport"),
            route_pin=ctx.get("route_pin") or cfg.get("route_pin"),
            temperature=cfg_temperature(cfg),
            trace={
                "traceparent": ctx.get("traceparent"),
                "session_id": ctx.get("session_id"),
                "run_id": ctx.get("run_id"),
                "capture_content": ctx.get("capture_content") is True,
            },
        )

    # Parity with nodejs: offline stub when no injected agent and no Gateway model.
    if not create_agent_injected and chat_model is None:
        return await _stub(ctx, tools, publish, system_prompt)

    user_text = ""
    inp = ctx.get("input")
    if isinstance(inp, dict) and isinstance(inp.get("text"), str):
        user_text = inp["text"]

    if not callable(create_agent):
        return await _stub(ctx, tools, publish, system_prompt)

    user_content: Any = user_text
    if isinstance(inp, dict) and isinstance(inp.get("attachments"), list) and inp["attachments"]:
        from attachments import user_content_with_attachments

        tenant = str((ctx.get("principal") or {}).get("tenant_id") or "")
        read_ref = ctx.get("read_attachment") or _default_read_ref(tenant)
        user_content = await user_content_with_attachments(user_text, inp["attachments"], read_ref)

    # LangChain create_agent is kwargs; injectable test doubles may take a single dict.
    if create_agent_injected:
        agent_obj = create_agent(
            {
                "model": chat_model if chat_model is not None else (cfg.get("model") or "aura-default"),
                "tools": tools,
                "system_prompt": system_prompt,
                "name": agent,
            }
        )
    else:
        agent_obj = create_agent(
            model=chat_model if chat_model is not None else (cfg.get("model") or "aura-default"),
            tools=tools,
            system_prompt=system_prompt,
            name=agent,
        )
    history = ctx.get("history") if isinstance(ctx.get("history"), list) else []
    if cite:
        history = [
            {**m, "content": strip_history_markers(m["content"])}
            if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("content"), str)
            else m
            for m in history
        ]
    published = False
    if stream and callable(raw_publish) and callable(getattr(agent_obj, "astream", None)):
        out, published = await _stream_agent(agent_obj, user_content, history, publish, ctx.get("run_id"))
    else:
        out = await _call_agent(agent_obj, user_content, history)
    text = ""
    if isinstance(out, dict):
        text = str(out.get("content") or out.get("text") or "")
        if not text and isinstance(out.get("messages"), list) and out["messages"]:
            last = out["messages"][-1]
            text = str(getattr(last, "content", None) or (last.get("content") if isinstance(last, dict) else "") or "")
    elif isinstance(out, str):
        text = out
    if stream and text and not published:
        await publish(ctx.get("run_id"), {"type": "token", "text": text})
    cut = _cut_answer(out)
    if cut and stream:
        await publish(ctx.get("run_id"), {"type": "CUSTOM", "name": "answer.truncated", "value": cut})
    cited = sources.finish(text) if sources is not None else None
    if cited:
        await publish(ctx.get("run_id"), {"type": "CUSTOM", "name": SOURCES_EVENT, "value": cited})
    tool_req = inp.get("tool") if isinstance(inp, dict) else None
    tool_result = await _invoke_matched_tool(match_input_tool(tools, tool_req), tool_req or {})
    return {"text": text, "toolResult": tool_result, "mode": "create_agent_stream" if published else "create_agent_invoke"}


def _cut_answer(state: Any) -> dict[str, Any] | None:
    """Whether the last model reply ended at the output limit (llm_gateway_model._read_reply)."""
    messages = state.get("messages") if isinstance(state, dict) else None
    meta = getattr(messages[-1], "response_metadata", None) if isinstance(messages, list) and messages else None
    if not isinstance(meta, dict) or meta.get("finish_reason") != "length":
        return None
    return {"tool_call": meta.get("tool_call_dropped") is True}


def _model_token_text(data: Any) -> str:
    """Text of one LangGraph `messages`-mode item (message chunk, metadata) when it is a token
    of this agent's own model call: AI chunks only, not tool output, not nested graphs."""
    msg, meta = data if isinstance(data, tuple) and len(data) == 2 else (data, {})
    if getattr(msg, "type", "") not in ("AIMessageChunk", "ai"):
        return ""
    ns = meta.get("langgraph_checkpoint_ns") if isinstance(meta, dict) else ""
    if isinstance(ns, str) and "|" in ns:
        return ""
    content = getattr(msg, "content", "")
    return content if isinstance(content, str) else ""


async def _stream_agent(agent_obj: Any, user_text: Any, history: list[dict[str, str]], publish, run_id) -> tuple[Any, bool]:
    """`messages` mode: each model token → `token` frame as it arrives. `values`: final state."""
    payload = {"messages": [*(history or []), {"role": "user", "content": user_text}]}
    final: Any = None
    published = False
    async for item in agent_obj.astream(payload, stream_mode=["messages", "values"]):
        if not (isinstance(item, tuple) and len(item) == 2 and isinstance(item[0], str)):
            continue
        mode, data = item
        if mode == "messages":
            piece = _model_token_text(data)
            if piece:
                published = True
                await publish(run_id, {"type": "token", "text": piece})
        elif mode == "values":
            final = data
    return final, published


async def _call_agent(agent_obj: Any, user_text: Any, history: list[dict[str, str]] | None = None) -> Any:
    payload = {"messages": [*(history or []), {"role": "user", "content": user_text}]}
    # Prefer ainvoke so GatewayChatModel._agenerate runs natively in fastapi loop.
    ainvoke = getattr(agent_obj, "ainvoke", None)
    if callable(ainvoke):
        result = ainvoke(payload)
        if isinstance(result, Awaitable):
            return await result
        return result
    invoke = getattr(agent_obj, "invoke", None)
    if callable(invoke):
        result = invoke(payload)
        if isinstance(result, Awaitable):
            return await result
        return result
    if callable(agent_obj):
        result = agent_obj(payload)
        if isinstance(result, Awaitable):
            return await result
        return result
    return {"content": ""}


async def _stub(ctx, tools, publish, system_prompt: str) -> dict[str, Any]:
    inp = ctx.get("input") if isinstance(ctx.get("input"), dict) else {}
    input_text = inp.get("text") if isinstance(inp.get("text"), str) else ""
    memory = ctx.get("memory_text") or ""
    if memory:
        reply = f"ack:{input_text or 'ok'}|mem:{str(memory)[:64]}"
    else:
        reply = f"ack:{input_text or 'ok'}"
    if ctx.get("stream") is not False and callable(ctx.get("publish_stream")):
        await publish(ctx.get("run_id"), {"type": "token", "text": reply[:24]})
        if len(reply) > 24:
            await publish(ctx.get("run_id"), {"type": "token", "text": reply[24:]})
    matched = match_input_tool(tools, inp.get("tool"))
    tool_result = None
    if matched:
        tool_req = inp["tool"]
        tool_result = await matched["invoke"](
            {
                "tool": tool_req.get("name") or tool_req.get("tool"),
                "server": tool_req.get("server") or "default",
                "version": tool_req.get("version") or "1.0.0",
                "arguments": tool_req.get("arguments") or {},
            }
        )
    return {
        "text": reply,
        "toolResult": tool_result,
        "mode": "stub_agent_loop",
        "system_prompt": system_prompt,
    }


def _try_load_create_agent() -> Callable | None:
    try:
        from langchain.agents import create_agent  # type: ignore
    except Exception:
        return None
    return create_agent
