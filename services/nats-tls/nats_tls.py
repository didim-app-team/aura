"""NATS client TLS from env (ARCHITECTURE §9.2 · deploy/docs/nats-mtls-secrets.md)."""

from __future__ import annotations

import os
import ssl
from collections.abc import Mapping
from typing import Any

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
