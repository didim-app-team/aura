"""NATS client connection: TLS from env (ARCHITECTURE §9.2 · deploy/docs/nats-mtls-secrets.md) and what
happens while NATS is away (services/nats-tls/DESIGN.md)."""

from __future__ import annotations

import asyncio
import os
import ssl
import time
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

# The first connect, and how long a caller waits for a lost connection to come back.
WAIT_S = 5.0

_VARS = ("NATS_TLS_CA_FILE", "NATS_TLS_CERT_FILE", "NATS_TLS_KEY_FILE")


def nats_tls_options(env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Keyword arguments for `nats.connect`: `{}` for plaintext, `{"tls": context}` for mTLS."""
    env = os.environ if env is None else env
    missing = [name for name in _VARS if not env.get(name)]
    if len(missing) == len(_VARS):
        return {}
    if missing:
        # Never fall back to plaintext on a half-finished setup.
        raise ValueError(f"nats_tls_incomplete:{','.join(missing)}")
    ca, cert, key = (env[name] for name in _VARS)
    context = ssl.create_default_context(cafile=ca)
    context.load_cert_chain(cert, key)
    return {"tls": context}


class NatsUnavailable(Exception):
    def __init__(self) -> None:
        super().__init__("nats_unavailable")


async def connect_nats(connect: Callable[..., Awaitable[Any]], url: str) -> Any:
    """Never stops reconnecting (nats-py gives up after 60 attempts, 2 minutes, by default). That option also
    makes the first connect endless, so that one is limited here."""
    options = nats_tls_options()
    try:
        return await asyncio.wait_for(connect(url, max_reconnect_attempts=-1, **options), WAIT_S)
    except asyncio.TimeoutError:
        raise NatsUnavailable from None


def when_connected(nc: Any) -> Callable[[], Awaitable[None]]:
    """`await ready()` before a publish or request. A short outage is waited out; once it has lasted WAIT_S
    every call fails at once. nats-py would keep what it is given while disconnected and send it on
    reconnect: a tool call could then run long after its caller gave up."""
    down_since: float | None = None

    async def ready() -> None:
        nonlocal down_since
        while not getattr(nc, "is_connected", True):
            down_since = down_since or time.monotonic()
            if nc.is_closed or time.monotonic() - down_since >= WAIT_S:
                raise NatsUnavailable
            await asyncio.sleep(0.05)
        down_since = None

    return ready
