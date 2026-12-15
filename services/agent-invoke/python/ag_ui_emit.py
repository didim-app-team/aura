"""AG-UI B+ publisher — stream payload = AG-UI + monotonic seq."""

from __future__ import annotations

import json
import time
import random
import string
from typing import Any, Awaitable, Callable, Optional

AG_UI_TYPES = frozenset(
    {
        "RUN_STARTED",
        "RUN_FINISHED",
        "RUN_ERROR",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
        "TOOL_CALL_RESULT",
        "STATE_SNAPSHOT",
        "CUSTOM",
        "RAW",
    }
)


def is_ag_ui_event(frame: Any) -> bool:
    return isinstance(frame, dict) and str(frame.get("type") or "") in AG_UI_TYPES


def _new_id(prefix: str) -> str:
    suffix = "".join(random.choices(string.ascii_lowercase + string.digits, k=8))
    return f"{prefix}-{int(time.time() * 1000):x}-{suffix}"


class AgUiPublisher:
    def __init__(
        self,
        raw_publish: Callable[[str, dict], Awaitable[Any]],
        *,
        run_id: Optional[str] = None,
        session_id: Optional[str] = None,
        agent: Optional[str] = None,
        version: Optional[str] = None,
    ) -> None:
        self._raw = raw_publish
        self.run_id = run_id
        self.session_id = session_id
        self.agent = agent
        self.version = version
        self.seq = 0
        self.message_id: Optional[str] = None
        self.text_open = False
        self._tool_open: list[str] = []

    async def emit(self, event: dict) -> dict:
        self.seq += 1
        out = {**event, "seq": self.seq}
        rid = self.run_id or event.get("runId")
        await self._raw(rid, out)
        return out

    async def _close_text(self) -> None:
        if not self.text_open or not self.message_id:
            return
        await self.emit({"type": "TEXT_MESSAGE_END", "messageId": self.message_id})
        self.text_open = False

    async def _ensure_text(self, preferred: Optional[str] = None) -> str:
        if self.text_open and self.message_id:
            return self.message_id
        self.message_id = preferred or _new_id("msg")
        await self.emit(
            {
                "type": "TEXT_MESSAGE_START",
                "messageId": self.message_id,
                "role": "assistant",
            }
        )
        self.text_open = True
        return self.message_id

    async def publish(self, run_id: str, frame: dict) -> Any:
        if not isinstance(frame, dict):
            return None
        if self.run_id is None:
            self.run_id = run_id

        if is_ag_ui_event(frame):
            if frame.get("type") == "TEXT_MESSAGE_START":
                self.message_id = frame.get("messageId") or self.message_id or _new_id("msg")
                self.text_open = True
            if frame.get("type") == "TEXT_MESSAGE_END":
                self.text_open = False
            if frame.get("type") in ("RUN_FINISHED", "RUN_ERROR"):
                await self._close_text()
            return await self.emit({**frame})

        t = str(frame.get("type") or "")
        if t == "run.started":
            return await self.emit(
                {
                    "type": "RUN_STARTED",
                    "runId": run_id or frame.get("run_id") or self.run_id,
                    "threadId": frame.get("session_id") or self.session_id,
                    "agent": frame.get("agent") or self.agent,
                    "version": frame.get("version") or self.version,
                }
            )
        if t == "token":
            mid = await self._ensure_text(frame.get("message_id"))
            return await self.emit(
                {
                    "type": "TEXT_MESSAGE_CONTENT",
                    "messageId": mid,
                    "delta": str(frame.get("text") or ""),
                }
            )
        if t == "tool.started":
            await self._close_text()
            tool_call_id = (
                frame.get("tool_call_id") or frame.get("toolCallId") or _new_id("call")
            )
            tool_call_name = frame.get("tool") or frame.get("toolCallName") or "tool"
            self._tool_open.append(tool_call_id)
            await self.emit(
                {
                    "type": "TOOL_CALL_START",
                    "toolCallId": tool_call_id,
                    "toolCallName": tool_call_name,
                    "parentMessageId": self.message_id,
                }
            )
            args = frame.get("args") if "args" in frame else frame.get("arguments")
            if args is not None:
                delta = args if isinstance(args, str) else json.dumps(args)
                return await self.emit(
                    {"type": "TOOL_CALL_ARGS", "toolCallId": tool_call_id, "delta": delta}
                )
            return None
        if t == "tool.finished":
            # Pair with the open TOOL_CALL_START when the frame has no id (older emit sites).
            tool_call_id = (
                frame.get("tool_call_id")
                or frame.get("toolCallId")
                or (self._tool_open[-1] if self._tool_open else "call-unknown")
            )
            if tool_call_id in self._tool_open:
                self._tool_open.remove(tool_call_id)
            await self.emit({"type": "TOOL_CALL_END", "toolCallId": tool_call_id})
            if "summary" in frame or "result" in frame:
                content = frame["result"] if "result" in frame else frame.get("summary")
                result = {
                    "type": "TOOL_CALL_RESULT",
                    "toolCallId": tool_call_id,
                    "content": content,
                }
                if frame.get("error") is not None:
                    result["error"] = frame["error"]
                return await self.emit(result)
            return None
        if t == "hitl.request":
            await self._close_text()
            return await self.emit(
                {
                    "type": "CUSTOM",
                    "name": "hitl.request",
                    "value": {
                        "interrupt_id": frame.get("interrupt_id"),
                        "payload": frame.get("payload"),
                    },
                }
            )
        if t == "a2ui":
            await self._close_text()
            value = (
                {"messages": frame["messages"]}
                if "messages" in frame
                else frame.get("payload") or frame
            )
            return await self.emit({"type": "CUSTOM", "name": "a2ui", "value": value})
        if t == "state.snapshot":
            snap = frame["state"] if "state" in frame else frame.get("snapshot")
            return await self.emit({"type": "STATE_SNAPSHOT", "snapshot": snap})
        if t == "error":
            await self._close_text()
            out = {"type": "RUN_ERROR", "message": frame.get("message") or "error"}
            if frame.get("code") is not None:
                out["code"] = frame.get("code")
            return await self.emit(out)
        if t == "run.completed":
            await self._close_text()
            return await self.emit(
                {
                    "type": "RUN_FINISHED",
                    "runId": run_id or self.run_id,
                    "threadId": self.session_id,
                }
            )
        return await self.emit({"type": "RAW", "event": frame})
