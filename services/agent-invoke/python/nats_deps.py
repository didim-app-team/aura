"""Live NATS Core helpers for agent_invoke python (resolve/recall/mcp/stream)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Awaitable, Callable

_deps: dict[str, Any] | None = None

# Longer than aura-nats-rpc-bridge waits for the Function (25s), so that its answer still arrives.
MCP_TIMEOUT_S = 27.0


def _nats_tls() -> Any:
    here = Path(__file__).resolve().parent
    for cand in (here, here.parent.parent / "nats-tls"):
        if (cand / "nats_tls.py").exists():
            if str(cand) not in sys.path:
                sys.path.insert(0, str(cand))
            break
    import nats_tls

    return nats_tls


def build_stream_subject(run_id: str) -> str:
    return f"aura.stream.{run_id}"


def build_control_subject(run_id: str) -> str:
    from run_control import build_control_subject as _build

    return _build(run_id)


async def create_nats_deps(
    *,
    servers: str | None = None,
    connect: Callable[..., Awaitable[Any]] | None = None,
    request_timeout_s: float = 5.0,
) -> dict[str, Any]:
    """Return resolve / recall / mcp_tool / publish_stream bound to one NATS connection."""
    import nats

    url = servers or os.environ.get("NATS_URL") or "nats://nats.aura.svc.cluster.local:4222"
    tls = _nats_tls()
    nc = await tls.connect_nats(connect or nats.connect, url)
    ready = tls.when_connected(nc)

    async def request_json(
        subject: str,
        payload: dict[str, Any] | None,
        traceparent: str | None = None,
        timeout_s: float = request_timeout_s,
    ) -> dict[str, Any]:
        extra = {"headers": {"traceparent": traceparent}} if traceparent else {}
        await ready()
        msg = await nc.request(
            subject,
            json.dumps(payload or {}).encode("utf-8"),
            timeout=timeout_s,
            **extra,
        )
        return json.loads(msg.data.decode("utf-8"))

    async def resolve(req: dict[str, Any]) -> dict[str, Any]:
        return await request_json("aura.rpc.control.resolve", req)

    async def recall(req: dict[str, Any]) -> dict[str, Any]:
        return await request_json("aura.rpc.memory.recall", req)

    async def mcp_tool(req: dict[str, Any], meta: dict[str, Any] | None = None) -> dict[str, Any]:
        """`meta["traceparent"]` → NATS header (rpc-bridge relays it to mcp_invoke) · `meta["timeout_s"]`."""
        m = meta or {}
        return await request_json("aura.rpc.mcp.tool", req, m.get("traceparent"), m.get("timeout_s", MCP_TIMEOUT_S))

    async def publish_spans(subject: str, payload: bytes, headers: dict[str, str]) -> None:
        """Span export (aura_otel_trace.Tracer publish): Core, fire-and-forget."""
        if getattr(nc, "is_connected", True):
            await nc.publish(subject, payload, headers=headers)

    async def publish_stream(run_id: str, frame: dict[str, Any] | None) -> None:
        await ready()
        await nc.publish(
            build_stream_subject(run_id),
            json.dumps(frame or {}).encode("utf-8"),
        )
        # Flush so Core subscribers (Gateway SSE pump) see frames before HTTP returns.
        if hasattr(nc, "flush"):
            await nc.flush(1)

    async def subscribe_control(run_id: str):
        """Async iterator of control messages for exact aura.control.<run_id>."""
        sub = await nc.subscribe(build_control_subject(run_id))
        try:
            async for msg in sub.messages:
                try:
                    yield json.loads(msg.data.decode("utf-8"))
                except Exception:
                    continue
        finally:
            if hasattr(sub, "unsubscribe"):
                await sub.unsubscribe()

    async def publish_capture(envelope: dict[str, Any] | None) -> None:
        """Turn end → JetStream aura.tasks.memory.capture (memory-capture Deployment)."""
        await ready()
        payload = json.dumps(envelope or {}).encode("utf-8")
        js = nc.jetstream() if hasattr(nc, "jetstream") else None
        if js is not None:
            await js.publish("aura.tasks.memory.capture", payload)
            return
        await nc.publish("aura.tasks.memory.capture", payload)

    async def publish_event(event: dict[str, Any]) -> None:
        """Envelope → JetStream, subject = its type. The stream keeps one event per id. Returns once stored."""
        await ready()
        await nc.jetstream().publish(event["type"], json.dumps(event).encode("utf-8"), headers={"Nats-Msg-Id": event["id"]})

    async def close() -> None:
        if nc is not None and hasattr(nc, "drain"):
            await nc.drain()
        elif nc is not None and hasattr(nc, "close"):
            await nc.close()

    return {
        "nc": nc,
        "resolve": resolve,
        "recall": recall,
        "mcp_tool": mcp_tool,
        "publish_stream": publish_stream,
        "subscribe_control": subscribe_control,
        "publish_capture": publish_capture,
        "publish_event": publish_event,
        "publish_spans": publish_spans,
        "close": close,
    }


async def get_nats_deps() -> dict[str, Any]:
    """Process-local singleton (Fission specialized pod reuse). A closed connection is replaced."""
    global _deps
    if _deps is not None and not _deps["nc"].is_closed:
        return _deps
    _deps = await create_nats_deps()
    return _deps
