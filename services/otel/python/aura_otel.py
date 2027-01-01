"""OTel attribute allowlist + secret sanitization (ARCHITECTURE §9.2 · §9.9).

Parity: services/otel/attributes.js · crates/aura-otel · ../testdata/attr-policy.json.
"""

from __future__ import annotations

import json
import re
from typing import Any

MASK = "***"
MAX_CONTENT_CHARS = 8192

REQUIRED_CONTEXT_KEYS = ("aura.tenant_id", "aura.session_id", "aura.run_id")

ALLOWED_ATTR_KEYS = frozenset(
    {
        *REQUIRED_CONTEXT_KEYS,
        "session.id",
        "openinference.span.kind",
        "aura.agent.name",
        "aura.agent.version",
        "aura.policy.result",
        "aura.error.code",
        "faas.name",
        "aura.function.name",
        "aura.rpc.subject",
        "messaging.system.name",
        "messaging.operation.name",
        "messaging.destination.name",
        "db.system.name",
        "db.operation.name",
        "db.query.summary",
        "db.query.text",
        "db.response.returned_rows",
        "server.address",
        "server.port",
        "error.type",
        "aura.mcp.server",
        "aura.mcp.version",
        "aura.mcp.tool",
        "llm.model_name",
        "llm.provider",
        "llm.token_count.prompt",
        "llm.token_count.completion",
        "llm.token_count.total",
        "llm.ttft_ms",
        "llm.tpot_ms",
        "aura.llm.route",
        "aura.llm.fallback_used",
        "aura.llm.cache_hit",
        "aura.nopsy.request_id",
        "aura.nopsy.resolved_model",
        "aura.nopsy.backend_pool",
        "llm.engine.kind",
        "llm.engine.kv_cache_usage_ratio",
        "llm.engine.queue_waiting",
    }
)

CONTENT_ATTR_KEYS = frozenset({"input.value", "output.value", "input.mime_type", "output.mime_type"})
CONTENT_ATTR_PREFIXES = ("llm.input_messages.", "llm.output_messages.")

_SENSITIVE_KEY = re.compile(
    r"^(secrets?|password|passwd|token|api[_-]?key|authorization|credential|private[_-]?key|client[_-]?secret)$",
    re.IGNORECASE,
)
_SENSITIVE_VALUE = re.compile(
    r"""\b(postgres(ql)?://[^\s"']+|Bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,})\b""",
    re.IGNORECASE,
)


class OtelAttrError(ValueError):
    """Message is the shared error code (e.g. ``missing_context:aura.run_id``)."""


def mask_secrets(value: Any) -> Any:
    if isinstance(value, list):
        return [mask_secrets(v) for v in value]
    if isinstance(value, dict):
        return {k: MASK if _SENSITIVE_KEY.match(k) else mask_secrets(v) for k, v in value.items()}
    return value


def is_content_key(key: str) -> bool:
    return key in CONTENT_ATTR_KEYS or key.startswith(CONTENT_ATTR_PREFIXES)


def _redact_content(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    return _SENSITIVE_VALUE.sub(MASK, raw)[:MAX_CONTENT_CHARS]


def sanitize_attributes(attrs: Any, *, capture_content: bool = False) -> dict[str, Any]:
    """Keep allowlisted scalars; content keys only with ``capture_content`` (redacted, truncated)."""
    if not isinstance(attrs, dict):
        return {}
    out: dict[str, Any] = {}
    for key, raw in mask_secrets(attrs).items():
        if raw is None or isinstance(raw, (dict, list)):
            continue
        if is_content_key(key):
            if capture_content:
                out[key] = _redact_content(raw)
            continue
        if key in ALLOWED_ATTR_KEYS:
            out[key] = raw
    return out


def assert_safe_attributes(attrs: Any, *, capture_content: bool = False) -> dict[str, Any]:
    """Strict check: disallowed key → missing correlation id → plaintext in non-content values."""
    if isinstance(attrs, dict):
        for key in attrs:
            if key not in ALLOWED_ATTR_KEYS and not is_content_key(key):
                raise OtelAttrError(f"disallowed_attr:{key}")
    clean = sanitize_attributes(attrs, capture_content=capture_content)
    for key in REQUIRED_CONTEXT_KEYS:
        if clean.get(key) in (None, ""):
            raise OtelAttrError(f"missing_context:{key}")
    for key, value in clean.items():
        if not is_content_key(key) and _SENSITIVE_VALUE.search(json.dumps(value, ensure_ascii=False)):
            raise OtelAttrError("plaintext_secret_in_attributes")
    return clean
