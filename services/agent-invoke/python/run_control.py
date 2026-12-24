"""Run control uplink (aura.control.<run_id>) — cancel / HITL / tool_result / a2ui.action."""

from __future__ import annotations

import asyncio
from typing import Any, Callable


def build_control_subject(run_id: str) -> str:
    if not run_id or any(c in run_id for c in ("*", ">", ".")):
        raise ValueError("run_id_invalid")
    return f"aura.control.{run_id}"


class RunControl:
    """In-process control state for one agent turn."""

    def __init__(self) -> None:
        self.cancelled = False
        self._on_cancel: list[Callable[[], Any]] = []
        self.tool_results: dict[str, Any] = {}
        self.a2ui_actions: list[dict[str, Any]] = []
        self._hitl: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._tool_wait: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._a2ui_wait: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._lock = asyncio.Lock()

    def apply(self, msg: dict[str, Any] | None) -> str:
        """Apply one control message. Returns action name or 'ignored'."""
        if not isinstance(msg, dict):
            return "ignored"
        t = msg.get("type")
        if t == "cancel":
            self.cancelled = True
            for bucket in (self._hitl, self._tool_wait, self._a2ui_wait):
                for fut in list(bucket.values()):
                    if not fut.done():
                        fut.set_exception(asyncio.CancelledError())
                bucket.clear()
            for fn in self._on_cancel:
                fn()
            self._on_cancel.clear()
            return "cancel"
        if t == "hitl.resume":
            interrupt_id = str(msg.get("interrupt_id") or "")
            if not interrupt_id:
                return "ignored"
            fut = self._hitl.pop(interrupt_id, None)
            if fut is not None and not fut.done():
                fut.set_result(msg if isinstance(msg.get("payload"), dict) else msg)
            return "hitl.resume"
        if t == "tool_result":
            tool_call_id = str(msg.get("toolCallId") or msg.get("tool_call_id") or "")
            if not tool_call_id:
                return "ignored"
            self.tool_results[tool_call_id] = msg.get("result")
            fut = self._tool_wait.pop(tool_call_id, None)
            if fut is not None and not fut.done():
                fut.set_result(msg)
            return "tool_result"
        if t == "a2ui.action":
            self.a2ui_actions.append(msg)
            surface_id = str(msg.get("surfaceId") or msg.get("surface_id") or "")
            for key in (surface_id, "*"):
                if not key:
                    continue
                fut = self._a2ui_wait.pop(key, None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
                    break
            return "a2ui.action"
        return "ignored"

    def on_cancel(self, fn: Callable[[], Any]) -> None:
        """Call `fn` once, on cancel (at once if that already happened)."""
        if self.cancelled:
            fn()
        else:
            self._on_cancel.append(fn)

    async def wait_hitl(
        self,
        interrupt_id: str,
        *,
        timeout_s: float = 120.0,
    ) -> dict[str, Any]:
        """Block until hitl.resume for interrupt_id, cancel, or timeout."""
        if self.cancelled:
            raise asyncio.CancelledError()
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        async with self._lock:
            self._hitl[interrupt_id] = fut
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s)
        except TimeoutError as err:
            async with self._lock:
                self._hitl.pop(interrupt_id, None)
            raise TimeoutError("hitl_timeout") from err

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise asyncio.CancelledError()

    async def wait_tool_result(
        self, tool_call_id: str, *, timeout_s: float = 120.0
    ) -> dict[str, Any]:
        if tool_call_id in self.tool_results:
            return {
                "type": "tool_result",
                "toolCallId": tool_call_id,
                "result": self.tool_results[tool_call_id],
            }
        if self.cancelled:
            raise asyncio.CancelledError()
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        async with self._lock:
            self._tool_wait[tool_call_id] = fut
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s)
        except TimeoutError as err:
            async with self._lock:
                self._tool_wait.pop(tool_call_id, None)
            raise TimeoutError("tool_result_timeout") from err

    async def wait_a2ui_action(
        self, surface_id: str | None = None, *, timeout_s: float = 120.0
    ) -> dict[str, Any]:
        key = surface_id or "*"
        for a in self.a2ui_actions:
            sid = str(a.get("surfaceId") or a.get("surface_id") or "")
            if surface_id is None or sid == str(surface_id):
                return a
        if self.cancelled:
            raise asyncio.CancelledError()
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        async with self._lock:
            self._a2ui_wait[key] = fut
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s)
        except TimeoutError as err:
            async with self._lock:
                self._a2ui_wait.pop(key, None)
            raise TimeoutError("a2ui_action_timeout") from err


async def pump_control(
    *,
    run_id: str,
    subscribe,
    control: RunControl,
    stop: asyncio.Event | None = None,
) -> None:
    """
    subscribe(subject) -> async iterator of dict messages.
    Stops on cancel, stop event, or iterator end.
    """
    subject = build_control_subject(run_id)
    async for msg in subscribe(subject):
        action = control.apply(msg if isinstance(msg, dict) else {})
        if action == "cancel":
            break
        if stop is not None and stop.is_set():
            break
