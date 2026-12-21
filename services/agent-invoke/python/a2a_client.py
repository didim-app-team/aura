"""A2A v1.0 JSON-RPC client — third-party agents behind entrypoint=aura:a2a (agent-a2a.md).

HTTP only inside agent_invoke. Injectable transport: ctx["a2a_transport"](url, headers, body)
→ (status, content_type, async iterator of bytes). Parity with nodejs/a2a-client.js.
"""

from __future__ import annotations

import asyncio
import json
import random
import string
import threading
import time
import urllib.error
import urllib.request
from typing import Any, AsyncIterator

A2A_ENTRYPOINT = "aura:a2a"
DEFAULT_PROTOCOL_VERSION = "1.0"
DONE_STATES = {"TASK_STATE_COMPLETED", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"}
FAIL_STATES = {
    "TASK_STATE_FAILED": "a2a_task_failed",
    "TASK_STATE_REJECTED": "a2a_task_rejected",
    "TASK_STATE_CANCELED": "cancelled",
}


def is_a2a_entrypoint(entrypoint: Any) -> bool:
    return entrypoint == A2A_ENTRYPOINT


def _fail(message: str, status: int, detail: str | None = None) -> RuntimeError:
    err = RuntimeError(message)
    setattr(err, "status", status)
    if message == "cancelled":
        setattr(err, "code", "cancelled")
    if detail is not None:
        setattr(err, "detail", detail)
    return err


def _new_id(prefix: str) -> str:
    suffix = "".join(random.choices(string.ascii_lowercase + string.digits, k=7))
    return f"{prefix}-{int(time.time() * 1000):x}-{suffix}"


def _headers(protocol_version: str | None, streaming: bool) -> dict[str, str]:
    return {
        "Content-Type": "application/json",
        "Accept": "text/event-stream" if streaming else "application/json",
        "A2A-Version": protocol_version or DEFAULT_PROTOCOL_VERSION,
    }


def build_a2a_request(text: str, streaming: bool = True, protocol_version: str | None = None) -> dict[str, Any]:
    rid = _new_id("a2a")
    return {
        "id": rid,
        "headers": _headers(protocol_version, streaming),
        "body": {
            "jsonrpc": "2.0",
            "id": rid,
            "method": "SendStreamingMessage" if streaming else "SendMessage",
            "params": {
                "message": {
                    "messageId": _new_id("msg"),
                    "role": "ROLE_USER",
                    "parts": [{"text": str(text or "")}],
                }
            },
        },
    }


def _parts_text(parts: Any) -> str:
    if not isinstance(parts, list):
        return ""
    return "".join(p["text"] for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str))


async def urllib_transport(url: str, headers: dict[str, str], body: bytes):
    """Default transport: urllib in a thread, body lines handed to the loop as they arrive."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()
    head: asyncio.Future = loop.create_future()
    done = object()

    def run() -> None:
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            resp = urllib.request.urlopen(req, timeout=300)
        except urllib.error.HTTPError as err:
            loop.call_soon_threadsafe(head.set_result, (err.code, "", None))
            return
        except Exception as err:  # noqa: BLE001 — surfaced as transport failure
            loop.call_soon_threadsafe(head.set_exception, err)
            return
        loop.call_soon_threadsafe(head.set_result, (resp.status, resp.headers.get("content-type") or "", True))
        try:
            for line in resp:
                loop.call_soon_threadsafe(queue.put_nowait, line)
        finally:
            resp.close()
            loop.call_soon_threadsafe(queue.put_nowait, done)

    threading.Thread(target=run, daemon=True).start()
    status, ctype, ok = await head

    async def chunks() -> AsyncIterator[bytes]:
        if not ok:
            return
        while True:
            item = await queue.get()
            if item is done:
                return
            yield item

    return status, ctype, chunks()


async def _rpc_messages(ctype: str, chunks: AsyncIterator[bytes]) -> AsyncIterator[dict[str, Any]]:
    if "text/event-stream" not in (ctype or "").lower():
        raw = b"".join([c async for c in chunks])
        yield json.loads(raw.decode("utf-8"))
        return
    buf = ""
    async for chunk in chunks:
        buf += chunk.decode("utf-8") if isinstance(chunk, (bytes, bytearray)) else str(chunk)
        while "\n" in buf:
            line, buf = buf.split("\n", 1)
            line = line.strip()
            if line.startswith("data:"):
                yield json.loads(line[5:].strip())
    last = buf.strip()
    if last.startswith("data:"):
        yield json.loads(last[5:].strip())


async def _post(transport, endpoint: str, headers: dict[str, str], body: dict[str, Any]):
    status, ctype, chunks = await transport(endpoint, headers, json.dumps(body).encode("utf-8"))
    if not (200 <= int(status) < 300):
        raise _fail(f"a2a_http_{status}", 502)
    return ctype, chunks


async def _cancel_task(transport, endpoint: str, protocol_version: str | None, task_id: str | None) -> None:
    if not task_id:
        return
    try:
        _ctype, chunks = await _post(
            transport,
            endpoint,
            _headers(protocol_version, False),
            {"jsonrpc": "2.0", "id": _new_id("a2a"), "method": "CancelTask", "params": {"id": task_id}},
        )
        async for _ in chunks:
            pass
    except Exception:  # noqa: BLE001 — best-effort
        pass


async def a2a_run_turn(ctx: dict[str, Any]) -> dict[str, Any]:
    """runTurn for entrypoint=aura:a2a (root or sub-agent)."""
    cfg = ctx.get("cfg") if isinstance(ctx.get("cfg"), dict) else {}
    endpoint = cfg.get("a2a_endpoint")
    if not isinstance(endpoint, str) or not endpoint:
        raise _fail("a2a_endpoint_required", 500)
    if not endpoint.lower().startswith(("http://", "https://")):
        raise _fail("a2a_endpoint_invalid", 500)
    transport = ctx.get("a2a_transport") or urllib_transport

    streaming = cfg.get("a2a_streaming") is not False
    protocol_version = cfg.get("a2a_protocol_version")
    stream = ctx.get("stream") is not False
    raw_publish = ctx.get("publish_stream")
    agent = ctx.get("agent")

    async def publish(text: str) -> None:
        if stream and callable(raw_publish) and text:
            frame = {"type": "token", "text": text}
            if agent:
                frame["agent"] = agent
            await raw_publish(ctx.get("run_id"), frame)

    inp = ctx.get("input") if isinstance(ctx.get("input"), dict) else {}
    text_in = inp.get("text") if isinstance(inp.get("text"), str) else ""
    req = build_a2a_request(text_in, streaming, protocol_version)
    ctype, chunks = await _post(transport, endpoint, req["headers"], req["body"])

    st: dict[str, Any] = {"task_id": None, "context_id": None, "state": None}
    acc = {"artifact": "", "message": "", "status": "", "published": False}

    def track(obj: dict[str, Any]) -> None:
        if obj.get("taskId") or obj.get("id"):
            st["task_id"] = obj.get("taskId") or obj.get("id")
        if obj.get("contextId"):
            st["context_id"] = obj["contextId"]
        status = obj.get("status") if isinstance(obj.get("status"), dict) else {}
        if status.get("state"):
            st["state"] = status["state"]
        msg = status.get("message") if isinstance(status.get("message"), dict) else {}
        s = _parts_text(msg.get("parts"))
        if s:
            acc["status"] = s

    async def emit(kind: str, text: str) -> None:
        acc[kind] += text
        if text:
            acc["published"] = True
            await publish(text)

    control = ctx.get("run_control")
    async for msg in _rpc_messages(ctype, chunks):
        if isinstance(msg, dict) and msg.get("error"):
            e = msg["error"]
            raise _fail("a2a_rpc_error", 502, str(e.get("message") or e.get("code") or "") if isinstance(e, dict) else str(e))
        r = msg.get("result") if isinstance(msg, dict) and isinstance(msg.get("result"), dict) else {}
        if isinstance(r.get("task"), dict):
            track(r["task"])
            for a in r["task"].get("artifacts") or []:
                await emit("artifact", _parts_text(a.get("parts") if isinstance(a, dict) else None))
        elif isinstance(r.get("message"), dict) and r["message"].get("role") != "ROLE_USER":
            await emit("message", _parts_text(r["message"].get("parts")))
        elif isinstance(r.get("artifactUpdate"), dict):
            track(r["artifactUpdate"])
            art = r["artifactUpdate"].get("artifact") if isinstance(r["artifactUpdate"].get("artifact"), dict) else {}
            await emit("artifact", _parts_text(art.get("parts")))
        elif isinstance(r.get("statusUpdate"), dict):
            track(r["statusUpdate"])
        if control is not None and getattr(control, "cancelled", False):
            await _cancel_task(transport, endpoint, protocol_version, st["task_id"])
            raise _fail("cancelled", 499)
        if st["state"] in FAIL_STATES:
            code = FAIL_STATES[st["state"]]
            raise _fail(code, 499 if code == "cancelled" else 502, acc["status"] or None)
        if st["state"] in DONE_STATES:
            break

    text = acc["artifact"] or acc["message"] or acc["status"]
    if text and not acc["published"]:
        await publish(text)
    return {"text": text, "mode": "a2a", "a2a": st}
