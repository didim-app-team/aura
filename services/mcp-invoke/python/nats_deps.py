"""Live NATS Core RR helpers for mcp_invoke (lab default URL)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Callable, Awaitable

_resolve: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None
_nc: Any = None
_ready: Callable[[], Awaitable[None]] | None = None


def _nats_tls() -> Any:
    here = Path(__file__).resolve().parent
    for cand in (here, here.parent.parent / "nats-tls"):
        if (cand / "nats_tls.py").exists():
            if str(cand) not in sys.path:
                sys.path.insert(0, str(cand))
            break
    import nats_tls

    return nats_tls


async def get_resolve() -> Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]:
    """The pod's shared connection. A closed one is replaced."""
    global _resolve, _nc, _ready
    if _resolve is not None and not _nc.is_closed:
        return _resolve
    import nats

    url = os.environ.get("NATS_URL") or "nats://nats.aura.svc.cluster.local:4222"
    tls = _nats_tls()
    nc = await tls.connect_nats(nats.connect, url)
    ready = tls.when_connected(nc)

    async def resolve(payload: dict[str, Any]) -> dict[str, Any]:
        await ready()
        msg = await nc.request(
            "aura.rpc.control.resolve",
            json.dumps(payload or {}).encode("utf-8"),
            timeout=5,
        )
        return json.loads(msg.data.decode("utf-8"))

    _nc, _ready = nc, ready
    _resolve = resolve
    return resolve


async def publish_event(event: dict[str, Any]) -> None:
    """Envelope → JetStream, subject = its type. The stream keeps one event per id."""
    await get_resolve()
    await _ready()
    await _nc.jetstream().publish(event["type"], json.dumps(event).encode("utf-8"), headers={"Nats-Msg-Id": event["id"]})


async def publish_spans(subject: str, payload: bytes, headers: dict[str, str]) -> None:
    """Span export (aura_otel_trace.Tracer publish): Core, fire-and-forget."""
    await get_resolve()
    if _nc.is_connected:
        await _nc.publish(subject, payload, headers=headers)
