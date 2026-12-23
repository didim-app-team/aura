"""Live NATS Core RR helpers for mcp_invoke (lab default URL)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Callable, Awaitable

_resolve: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None


def _tls_options() -> dict[str, Any]:
    here = Path(__file__).resolve().parent
    for cand in (here, here.parent.parent / "nats-tls"):
        if (cand / "nats_tls.py").exists():
            if str(cand) not in sys.path:
                sys.path.insert(0, str(cand))
            break
    from nats_tls import nats_tls_options

    return nats_tls_options()


async def get_resolve() -> Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]:
    global _resolve
    if _resolve is not None:
        return _resolve
    import nats

    url = os.environ.get("NATS_URL") or "nats://nats.aura.svc.cluster.local:4222"
    nc = await nats.connect(url, **_tls_options())

    async def resolve(payload: dict[str, Any]) -> dict[str, Any]:
        msg = await nc.request(
            "aura.rpc.control.resolve",
            json.dumps(payload or {}).encode("utf-8"),
            timeout=5,
        )
        return json.loads(msg.data.decode("utf-8"))

    _resolve = resolve
    return resolve
