"""First gate of tool approval (deploy/docs/hitl-approval.md §4 · parity with nodejs/tool-gate.js).

Every MCP call of a turn passes here, outside any bundle. mcp_invoke checks the proof again (§5).
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

if not (Path(__file__).resolve().parent / "hitl_approval.py").exists():  # repo layout
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "hitl"))
from hitl_approval import args_sha256, enforce_mode, hitl_event, policy_for, uuidv7  # noqa: E402

EVENT_REQUESTED = "aura.events.agent.hitl.requested"
EVENT_EXPIRED = "aura.events.agent.hitl.expired"
MAX_ARGS_BYTES = 64 * 1024
# Fission functionTimeout of aura-agent-invoke(-py): the whole turn must end inside it.
FUNCTION_TIMEOUT_S = 120.0
# Left after a decision for the tool call and the answer.
RESERVE_S = 15.0
# With less than this to decide in, asking is pointless.
MIN_WAIT_S = 5.0
# A decision the Gateway took in the last moment is still on its way.
GRACE_S = 2.0


class RunCancelled(Exception):
    """The user cancelled the run. Not CancelledError: that would mean that the handler itself is torn down."""


def _refuse(error: str, **extra: Any) -> dict[str, Any]:
    return {"ok": False, "error": error, **extra}


def tightened(cfg_tools: Any, req: dict[str, Any]) -> bool:
    """cfg.tools[].approval_required (§3.5): names or "*". It can only add an approval."""
    for s in cfg_tools if isinstance(cfg_tools, list) else []:
        if not isinstance(s, dict) or s.get("server") != req.get("server") or s.get("version") != req.get("version"):
            continue
        v = s.get("approval_required")
        if (req.get("tool") in v or "*" in v) if isinstance(v, list) else bool(v):
            return True
    return False


def _type_of(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int) or (isinstance(v, float) and v.is_integer()):
        return "integer"
    return {float: "number", str: "string", list: "array", dict: "object"}.get(type(v), "unknown")


def schema_accepts(schema: Any, v: Any) -> bool:
    """Edited arguments against the tool's own input schema: the keywords tools really use.

    Others are ignored, the MCP still validates its input.
    """
    if not isinstance(schema, dict):
        return schema is not False
    t = _type_of(v)
    want = schema.get("type")
    if want is not None:
        types = want if isinstance(want, list) else [want]
        if t not in types and not (t == "integer" and "number" in types):
            return False
    if isinstance(schema.get("enum"), list) and not any(e == v and _type_of(e) == t for e in schema["enum"]):
        return False
    for key in ("anyOf", "oneOf"):
        if isinstance(schema.get(key), list) and not any(schema_accepts(s, v) for s in schema[key]):
            return False

    def within(n: float, low: str, high: str) -> bool:
        lo, hi = schema.get(low), schema.get(high)
        return not (isinstance(lo, (int, float)) and n < lo) and not (isinstance(hi, (int, float)) and n > hi)

    if t == "string":
        return within(len(v), "minLength", "maxLength")
    if t in ("number", "integer"):
        return within(v, "minimum", "maximum")
    if t == "array":
        return within(len(v), "minItems", "maxItems") and all(schema_accepts(schema.get("items"), x) for x in v)
    if t == "object":
        props = schema.get("properties") or {}
        if any(k not in v for k in schema.get("required") or []):
            return False
        return all(schema_accepts(props[k] if k in props else schema.get("additionalProperties"), x) for k, x in v.items())
    return True


async def _side_effect(what: str, fn: Any, *args: Any) -> None:
    """The audit trail's authority is the Gateway's `decided` event. These must not fail a turn."""
    try:
        if callable(fn):
            await fn(*args)
    except Exception as err:
        print(f"hitl: {what} failed: {err}", flush=True)


@dataclass
class Verdict:
    """`error` refuses the call, `ask` asks a person, neither runs it."""

    policy: dict[str, Any] | None = None
    mode: str | None = None
    error: str | None = None
    ask: bool = False
    args: dict[str, Any] = field(default_factory=dict)
    args_hash: str | None = None
    wait_s: float = 0.0


class ToolGate:
    def __init__(
        self,
        *,
        task: dict[str, Any],
        cfg_tools: Any,
        stream: bool,
        run_control: Callable[[], Any],
        publish_stream: Callable[..., Awaitable[Any]],
        publish_event: Any = None,
        started_at: float,
        enforce: str | None = None,
        min_wait_s: float = MIN_WAIT_S,
        grace_s: float = GRACE_S,
    ) -> None:
        """run_control is a getter: the handler creates it after the tools are bound. started_at = monotonic."""
        self.enforce = enforce or enforce_mode()
        self._task = task
        self._cfg_tools = cfg_tools
        self._stream = stream
        self._run_control = run_control
        self._publish_stream = publish_stream
        self._publish_event = publish_event
        self._started_at = started_at
        self._min_wait_s = min_wait_s
        self._grace_s = grace_s
        self._schemas: dict[tuple[Any, Any, Any], Any] = {}  # from tools/list replies

    async def run(self, req: dict[str, Any], info: dict[str, Any], resolved: Any, send) -> Any:
        """req = aura.rpc.mcp.tool request · resolved = kind=mcp resolve response, None when the call failed."""
        if self.enforce == "off":
            return await send(req)
        if self.enforce == "on":
            # Only a decision taken below may put a proof on the request.
            req.pop("approval", None)
        req.pop("hitl_event_id", None)
        # mcp_invoke names the call by these in its own refusal event (§6).
        req["run_id"] = self._task["run_id"]
        req["tool_call_id"] = info.get("tool_call_id")
        verdict = self._judge(req, info, resolved)
        if self.enforce == "shadow":
            await self._shadow(req, info, verdict)
        elif verdict.error:
            return _refuse(verdict.error)
        if req.get("action") == "list":
            return await self._list(req, resolved, send)
        if self.enforce == "on" and verdict.ask:
            return await self._ask(req, info, verdict, send)
        return await send(req)

    def _judge(self, req: dict[str, Any], info: dict[str, Any], resolved: Any) -> Verdict:
        """What `on` does with a call. `shadow` reports the same verdict, so a refusal that is added here is
        seen before it blocks anybody."""
        if isinstance(resolved, dict) and resolved.get("type") == "control.resolve.error":
            return Verdict(error=str(resolved.get("error") or "resolve_failed"))
        is_list = req.get("action") == "list"
        policy = policy_for(resolved, "*" if is_list else req.get("tool"))
        if policy is None:
            return Verdict(error="approval_policy_unavailable")
        if is_list:
            return Verdict()
        mode = policy["mode"]
        if mode == "auto" and (info.get("approval_required") or tightened(self._cfg_tools, req)):
            mode = "required"
        v = Verdict(policy=policy, mode=mode)
        if mode == "deny":
            v.error = "tool_denied_by_policy"
        elif mode != "auto":
            v.error = self._unanswerable(req, v)
            v.ask = v.error is None
        return v

    def _interactive(self) -> bool:
        return bool(self._stream and self._run_control() is not None)

    def _unanswerable(self, req: dict[str, Any], v: Verdict) -> str | None:
        if not self._interactive():
            return "approval_required_noninteractive"
        v.args = req.get("arguments") if isinstance(req.get("arguments"), dict) else {}
        try:
            size = len(json.dumps(v.args, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            v.args_hash = args_sha256(v.args)
        except (TypeError, ValueError):  # not JSON, or a number the other side would read differently
            return "approval_args_invalid"
        if size > MAX_ARGS_BYTES:
            return "approval_args_too_large"
        left = self._started_at + FUNCTION_TIMEOUT_S - RESERVE_S - time.monotonic()
        v.wait_s = min(float(v.policy.get("timeout_s") or 60), left)
        return "hitl_timeout" if v.wait_s < self._min_wait_s else None

    async def _list(self, req: dict[str, Any], resolved: Any, send) -> Any:
        out = await send(req)
        if not isinstance(out, dict) or not isinstance(out.get("tools"), list):
            return out
        for t in out["tools"]:
            if isinstance(t, dict) and t.get("name"):
                self._schemas[(req.get("server"), req.get("version"), t["name"])] = t.get("inputSchema")
        if self.enforce != "on":
            return out
        kept = [t for t in out["tools"] if not isinstance(t, dict) or policy_for(resolved, t.get("name"))["mode"] != "deny"]
        return {**out, "tools": kept}

    def _describe(self, req, info, policy, interrupt_id: str, args_hash: str | None) -> dict[str, Any]:
        return {
            "interrupt_id": interrupt_id,
            "run_id": self._task["run_id"],
            "tool_call_id": info.get("tool_call_id") or interrupt_id,
            "server": req.get("server"),
            "version": req.get("version"),
            "tool": req.get("tool"),
            "risk": (policy.get("risk") or "medium") if policy else None,
            "agent": info.get("agent") or self._task["agent"],
            "args_sha256": args_hash,
            "principal_id": self._task["principal"]["id"],
        }

    async def _emit(self, event_type: str, detail: dict[str, Any], event_id: str | None = None) -> None:
        if callable(self._publish_event):
            await self._publish_event(hitl_event(event_type, self._task["principal"]["tenant_id"], detail, event_id))

    async def _shadow(self, req: dict[str, Any], info: dict[str, Any], v: Verdict) -> None:
        event_id = uuidv7()
        is_list = req.get("action") == "list"
        if not is_list:
            # mcp_invoke judges calls as well. Both report under this id, and only one of the two is kept (§6).
            req["hitl_event_id"] = event_id
        if v.error is None and not v.ask:
            return
        args_hash = v.args_hash
        if args_hash is None and not is_list:
            try:
                args_hash = args_sha256(req.get("arguments") or {})
            except (TypeError, ValueError):
                pass
        detail = {
            **self._describe(req, info, v.policy, event_id, args_hash),
            "mode": v.mode,
            "enforce": "shadow",
            "interactive": self._interactive(),
            "reason": v.error,
            **({"tool": "*"} if is_list else {}),
        }
        await _side_effect("shadow event", self._emit, EVENT_REQUESTED, detail, event_id)

    async def _ask(self, req: dict[str, Any], info: dict[str, Any], v: Verdict, send) -> Any:
        control, args, wait_s = self._run_control(), v.args, v.wait_s
        interrupt_id = uuidv7()
        detail = self._describe(req, info, v.policy, interrupt_id, v.args_hash)
        server, version, tool = req.get("server"), req.get("version"), req.get("tool")
        schema = info.get("schema") or self._schemas.get((server, version, tool))
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=wait_s)
        # Listen before asking: the answer can be faster than the next line.
        answered = asyncio.ensure_future(control.wait_hitl(interrupt_id, timeout_s=wait_s + self._grace_s))
        await asyncio.sleep(0)
        try:
            await _side_effect("requested event", self._emit, EVENT_REQUESTED, detail)
            await self._publish_stream(
                self._task["run_id"],
                {
                    "type": "CUSTOM",
                    "name": "hitl.request",
                    "value": {
                        "id": interrupt_id,
                        "interrupt_id": interrupt_id,
                        "reason": "tool_call",
                        "toolCallId": detail["tool_call_id"],
                        "message": f"{server}.{tool} 실행을 승인하시겠습니까?",
                        "expiresAt": expires_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                        "responseSchema": {
                            "type": "object",
                            "required": ["decision"],
                            "properties": {
                                "decision": {"enum": ["approve", "edit", "reject"] if schema else ["approve", "reject"]},
                                **({"args": schema} if schema else {}),
                                "comment": {"type": "string"},
                            },
                        },
                        "metadata": {
                            "server": server,
                            "version": version,
                            "tool": tool,
                            "risk": detail["risk"],
                            "agent": detail["agent"],
                            "args": args,
                            # Without the tool's schema an edit could not be checked.
                            "editable": bool(schema),
                        },
                    },
                },
            )
            msg = await answered
        except (TimeoutError, asyncio.CancelledError):
            answered.cancel()
            reason = "cancelled" if control.cancelled else "timeout"
            task = asyncio.current_task()
            # A cancel of the run also cancels the turn's task (handler `_until_cancelled`): still say so below.
            if task is not None and task.cancelling() and not control.cancelled:  # the turn itself is being torn down
                raise
            await _side_effect("expired event", self._emit, EVENT_EXPIRED, {**detail, "reason": reason})
            if reason == "cancelled":
                raise RunCancelled("cancelled") from None
            await self._settle(detail, "expired")
            return _refuse("hitl_timeout")
        except BaseException:
            answered.cancel()
            raise

        answer = msg.get("payload") if isinstance(msg.get("payload"), dict) else {}
        decision = answer.get("decision")
        comment = {"comment": answer["comment"]} if isinstance(answer.get("comment"), str) and answer["comment"] else {}
        if decision == "reject":
            await self._settle(detail, "rejected")
            return _refuse("rejected_by_human", **comment)
        if decision not in ("approve", "edit") or not isinstance(msg.get("approval"), str):
            await self._settle(detail, "rejected")
            return _refuse("approval_invalid")
        if decision == "approve":
            await self._settle(detail, "approved")
            return await send({**req, "arguments": args, "approval": msg["approval"]})
        edited = answer.get("args")
        edited_hash = None
        if isinstance(edited, dict) and schema and schema_accepts(schema, edited):
            try:
                edited_hash = args_sha256(edited)
            except ValueError:
                pass
        if edited_hash is None:
            await self._settle(detail, "rejected")
            return _refuse("approval_args_invalid")
        await self._settle({**detail, "args_sha256": edited_hash}, "edited")
        out = await send({**req, "arguments": edited, "approval": msg["approval"]})
        # The model asked for something else: tell it what really ran.
        note = {"edited_by_human": {"arguments": edited, **comment}}
        return {**out, **note} if isinstance(out, dict) else {"result": out, **note}

    async def _settle(self, detail: dict[str, Any], decision: str) -> None:
        await self._publish_stream(
            self._task["run_id"],
            {
                "type": "CUSTOM",
                "name": "hitl.resolved",
                "value": {
                    "interrupt_id": detail["interrupt_id"],
                    "toolCallId": detail["tool_call_id"],
                    "server": detail["server"],
                    "version": detail["version"],
                    "tool": detail["tool"],
                    "decision": decision,
                    "args_sha256": detail["args_sha256"],
                },
            },
        )
