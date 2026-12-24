"""Function-side LLM client — sole egress to cluster LLM Gateway (ARCHITECTURE §9.4).

Parity with client.js: assert_function_llm_egress + chat_completions (+ optional route_pin).
"""

from __future__ import annotations

from typing import Any, Awaitable, Callable, Mapping
from urllib.parse import urlparse

GATEWAY_HOSTS = frozenset(
    {
        "aura-llm-gateway",
        "aura-llm-gateway.aura",
        "aura-llm-gateway.aura.svc",
        "aura-llm-gateway.aura.svc.cluster.local",
        "localhost",
        "127.0.0.1",
    }
)

PROVIDER_BLOCKLIST = frozenset(
    {
        "api.openai.com",
        "api.anthropic.com",
        "generativelanguage.googleapis.com",
        "api.cohere.ai",
        "api.mistral.ai",
        "api.groq.com",
        "openrouter.ai",
    }
)

Transport = Callable[[dict[str, Any]], Awaitable[dict[str, Any]] | dict[str, Any]]


class LlmEgressError(Exception):
    def __init__(self, code: str, message: str | None = None):
        super().__init__(message or code)
        self.code = code


def extract_host(url_or_host: str) -> str:
    if not url_or_host or not isinstance(url_or_host, str):
        raise LlmEgressError("url_required")
    host = url_or_host.strip()
    if "://" in host:
        parsed = urlparse(host)
        host = parsed.hostname or ""
        if not host:
            raise LlmEgressError("url_invalid")
    elif "/" in host:
        host = host.split("/", 1)[0]
    if ":" in host and not host.startswith("["):
        host = host.split(":", 1)[0]
    return host.lower()


def assert_function_llm_egress(url: str) -> None:
    host = extract_host(url)
    for blocked in PROVIDER_BLOCKLIST:
        if host == blocked or host.endswith(f".{blocked}"):
            err = LlmEgressError("provider_direct_forbidden", f"provider_direct_forbidden:{host}")
            err.host = host  # type: ignore[attr-defined]
            raise err
    if host not in GATEWAY_HOSTS:
        err = LlmEgressError("provider_direct_forbidden", f"provider_direct_forbidden:{host}")
        err.host = host  # type: ignore[attr-defined]
        raise err


async def consume_chat_sse(lines: Any, on_delta: Callable[[str], Any]) -> dict[str, Any]:
    """Gateway SSE (`stream: true`): chunk content → on_delta; final chat.completion → returned."""
    import json as _json

    final: dict[str, Any] | None = None
    async for raw in lines:
        line = raw.rstrip("\r")
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data or data == "[DONE]":
            continue
        try:
            obj = _json.loads(data)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("object") == "chat.completion.chunk":
            choices = obj.get("choices") or [{}]
            piece = ((choices[0] or {}).get("delta") or {}).get("content")
            if isinstance(piece, str) and piece:
                res = on_delta(piece)
                if isinstance(res, Awaitable):
                    await res
        else:
            final = obj
    return final or {}


class LlmGatewayClient:
    def __init__(self, *, base_url: str, transport: Transport | None = None):
        if not base_url or not isinstance(base_url, str):
            raise LlmEgressError("base_url_required")
        assert_function_llm_egress(base_url)
        self._base = base_url.rstrip("/")
        self._transport = transport

    async def chat_completions(self, req: Mapping[str, Any]) -> dict[str, Any]:
        r = dict(req or {})
        tenant_id = r.get("tenant_id")
        if not tenant_id or not isinstance(tenant_id, str):
            raise LlmEgressError("tenant_id_required")
        body: dict[str, Any] = {
            "model": r.get("model"),
            "messages": r.get("messages"),
        }
        if r.get("stream") is not None:
            body["stream"] = r["stream"]
        if r.get("tools") is not None:
            body["tools"] = r["tools"]
        if r.get("tool_choice") is not None:
            body["tool_choice"] = r["tool_choice"]
        if r.get("max_tokens") is not None:
            body["max_tokens"] = r["max_tokens"]
        if r.get("temperature") is not None:
            body["temperature"] = r["temperature"]
        headers = {
            "content-type": "application/json",
            "x-aura-tenant-id": tenant_id,
        }
        pin = r.get("route_pin")
        if pin is not None and pin != "":
            headers["x-aura-route-pin"] = str(pin)
        # Trace context for the Gateway's LLM span — headers only (agent-observability-phoenix.md §2).
        for key, name in (("traceparent", "traceparent"), ("session_id", "x-aura-session-id"), ("run_id", "x-aura-run-id")):
            if isinstance(r.get(key), str) and r[key]:
                headers[name] = r[key]
        if r.get("capture_content") is True:
            headers["x-aura-capture-content"] = "true"
        path = "/v1/chat/completions"
        on_delta = r.get("on_delta") if r.get("stream") and callable(r.get("on_delta")) else None
        if callable(self._transport):
            out = self._transport(
                {
                    "method": "POST",
                    "url": f"{self._base}{path}",
                    "path": path,
                    "headers": headers,
                    "body": body,
                    **({"on_delta": on_delta} if on_delta else {}),
                }
            )
            if isinstance(out, Awaitable):
                return await out
            return out
        # Async HTTP — must not block FastAPI / create_agent.ainvoke event loop (node uses fetch).
        import httpx

        if on_delta is not None:
            import json as _json

            async with httpx.AsyncClient(timeout=httpx.Timeout(120.0)) as http:
                async with http.stream("POST", f"{self._base}{path}", headers=headers, json=body) as resp:
                    if "event-stream" in str(resp.headers.get("content-type", "")):
                        final = await consume_chat_sse(resp.aiter_lines(), on_delta)
                        status = final.get("status") if isinstance(final.get("status"), int) else resp.status_code
                        return {"status": status, "body": final}
                    raw = await resp.aread()
                    try:
                        payload = _json.loads(raw) if raw else {}
                    except ValueError:
                        payload = {}
                    return {"status": resp.status_code, "body": payload if isinstance(payload, dict) else {}}
        async with httpx.AsyncClient(timeout=httpx.Timeout(120.0)) as http:
            resp = await http.post(f"{self._base}{path}", headers=headers, json=body)
            try:
                payload = resp.json() if resp.content else {}
            except ValueError:
                payload = {}
            if not isinstance(payload, dict):
                payload = {}
            return {"status": resp.status_code, "body": payload}


def create_llm_gateway_client(
    *, base_url: str, transport: Transport | None = None
) -> LlmGatewayClient:
    return LlmGatewayClient(base_url=base_url, transport=transport)
