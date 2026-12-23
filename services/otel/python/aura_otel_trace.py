"""Minimal tracer + NATS Core span exporter (deploy/docs/agent-observability-phoenix.md §2).

Ended spans → bounded queue (full → drop) → per-tenant OTLP ``ExportTraceServiceRequest`` protobuf
batches (≤64 spans · ≤512 KiB) → ``publish("aura.otel.traces", bytes, {"x-project-name": tenant})``.
No dependencies: the wire format is standard OTLP; aura-otlp-ingester decodes it.
Parity: services/otel/trace.js · crates/aura-otel/src/trace.rs.
"""

from __future__ import annotations

import json
import os
import re
import struct
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from aura_otel import sanitize_attributes

SUBJECT = "aura.otel.traces"
PROJECT_HEADER = "x-project-name"
MAX_BATCH_SPANS = 64
MAX_BATCH_BYTES = 512 * 1024
KIND_INTERNAL, KIND_SERVER, KIND_CLIENT = 1, 2, 3
STATUS_OK, STATUS_ERROR = 1, 2

_TRACEPARENT = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")


def parse_traceparent(value: Any) -> dict[str, Any] | None:
    m = _TRACEPARENT.match(value.strip().lower()) if isinstance(value, str) else None
    if not m or set(m[1]) == {"0"} or set(m[2]) == {"0"}:
        return None
    return {"trace_id": m[1], "span_id": m[2], "flags": int(m[3], 16)}


def format_traceparent(trace_id: str, span_id: str, flags: int = 1) -> str:
    return f"00-{trace_id}-{span_id}-{flags:02x}"


# ---- protobuf (proto3 wire) -------------------------------------------------------------------


def _varint(n: int) -> bytes:
    n &= (1 << 64) - 1
    out = bytearray()
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)
    return bytes(out)


def _tag(f: int, wire: int) -> bytes:
    return _varint((f << 3) | wire)


def _len(f: int, b: bytes) -> bytes:
    return _tag(f, 2) + _varint(len(b)) + b


def _str(f: int, s: Any) -> bytes:
    return _len(f, str(s).encode("utf-8"))


def _fixed64(f: int, n: int) -> bytes:
    return _tag(f, 1) + struct.pack("<Q", n & ((1 << 64) - 1))


def _vint(f: int, n: int) -> bytes:
    return _tag(f, 0) + _varint(n)


def _any(v: Any) -> bytes:
    if isinstance(v, str):
        return _str(1, v)
    if isinstance(v, bool):
        return _vint(2, int(v))
    if isinstance(v, int):
        return _vint(3, v)
    if isinstance(v, float):
        return _tag(4, 1) + struct.pack("<d", v)
    return _str(1, json.dumps(v, ensure_ascii=False))


def _attrs(f: int, obj: dict[str, Any]) -> bytes:
    return b"".join(_len(f, _str(1, k) + _len(2, _any(obj[k]))) for k in sorted(obj))


@dataclass
class SpanRecord:
    trace_id: str
    span_id: str
    parent_span_id: str | None
    name: str
    kind: int
    start_ns: int
    end_ns: int = 0
    attributes: dict[str, Any] = field(default_factory=dict)
    events: list[dict[str, Any]] = field(default_factory=list)
    status: dict[str, Any] | None = None


def encode_span(s: SpanRecord) -> bytes:
    out = _len(1, bytes.fromhex(s.trace_id)) + _len(2, bytes.fromhex(s.span_id))
    if s.parent_span_id:
        out += _len(4, bytes.fromhex(s.parent_span_id))
    out += _str(5, s.name) + _vint(6, s.kind or KIND_INTERNAL)
    out += _fixed64(7, s.start_ns) + _fixed64(8, s.end_ns) + _attrs(9, s.attributes)
    for e in s.events:
        out += _len(11, _fixed64(1, e["time_ns"]) + _str(2, e["name"]) + _attrs(3, e.get("attributes") or {}))
    if s.status and s.status.get("code"):
        st = _str(2, s.status["message"]) if s.status.get("message") else b""
        out += _len(15, st + _vint(3, s.status["code"]))
    return out


def encode_requests(
    spans: list[SpanRecord], *, service: str = "aura", max_spans: int = MAX_BATCH_SPANS, max_bytes: int = MAX_BATCH_BYTES
) -> tuple[list[bytes], int]:
    """Requests of ≤max_spans spans and ≤max_bytes bytes; returns (payloads, dropped oversized spans)."""
    resource = _len(1, _attrs(1, {"service.name": service or "aura"}))
    scope = _len(1, _str(1, "aura"))

    def wrap(encoded: list[bytes]) -> bytes:
        scope_spans = scope + b"".join(_len(2, b) for b in encoded)
        return _len(1, resource + _len(2, scope_spans))

    overhead = len(wrap([])) + 16
    payloads: list[bytes] = []
    oversized = 0
    cur: list[bytes] = []
    cur_bytes = overhead
    for s in spans:
        b = encode_span(s)
        cost = len(b) + 6
        if overhead + cost > max_bytes:
            oversized += 1
            continue
        if len(cur) >= max_spans or cur_bytes + cost > max_bytes:
            payloads.append(wrap(cur))
            cur, cur_bytes = [], overhead
        cur.append(b)
        cur_bytes += cost
    if cur:
        payloads.append(wrap(cur))
    return payloads, oversized


# ---- tracer -----------------------------------------------------------------------------------

Publish = Callable[[str, bytes, dict[str, str]], Awaitable[None] | None]


class Span:
    def __init__(self, tracer: "Tracer", rec: SpanRecord, attrs: dict[str, Any], capture: bool) -> None:
        self._tracer, self._rec, self._raw, self._capture, self._ended = tracer, rec, dict(attrs), capture, False
        self.trace_id, self.span_id = rec.trace_id, rec.span_id

    def traceparent(self) -> str:
        return format_traceparent(self.trace_id, self.span_id)

    def set_attributes(self, attrs: dict[str, Any]) -> "Span":
        if not self._ended:
            self._raw.update(attrs)
        return self

    def set_error(self, err: Any) -> "Span":
        msg = (str(err) or type(err).__name__)[:512]
        self._rec.status = {"code": STATUS_ERROR, "message": msg}
        etype = type(err).__name__ if isinstance(err, BaseException) else "Error"
        self._rec.events.append(
            {"time_ns": self._tracer.now(), "name": "exception",
             "attributes": {"exception.type": etype, "exception.message": msg}}
        )
        return self

    def set_ok(self) -> "Span":
        if not self._rec.status:
            self._rec.status = {"code": STATUS_OK}
        return self

    def end(self) -> None:
        if self._ended:
            return
        self._ended = True
        self._rec.end_ns = self._tracer.now()
        self._rec.attributes = sanitize_attributes(self._raw, capture_content=self._capture)
        self._tracer._enqueue(self._rec)


class Tracer:
    def __init__(
        self,
        publish: Publish | None = None,
        *,
        service: str = "aura",
        max_queue: int = 2048,
        capture_content: bool = False,
        now: Callable[[], int] | None = None,
        ids: tuple[Callable[[], str], Callable[[], str]] | None = None,
    ) -> None:
        self.publish, self.service, self.max_queue, self.capture_content = publish, service, max_queue, capture_content
        self.now = now or time.time_ns
        self._new_trace, self._new_span = ids or (lambda: os.urandom(16).hex(), lambda: os.urandom(8).hex())
        self.queue: list[SpanRecord] = []
        self.stats = dict.fromkeys(
            ("ended", "published", "dropped_full", "dropped_no_tenant", "dropped_oversized", "dropped_publish"), 0
        )

    def start_span(
        self,
        name: str,
        *,
        parent: Any = None,
        kind: int = KIND_INTERNAL,
        attributes: dict[str, Any] | None = None,
        capture_content: bool | None = None,
    ) -> Span:
        p = parse_traceparent(parent) if isinstance(parent, str) else parent
        if isinstance(p, Span):
            p = {"trace_id": p.trace_id, "span_id": p.span_id}
        rec = SpanRecord(
            trace_id=p["trace_id"] if p else self._new_trace(),
            span_id=self._new_span(),
            parent_span_id=p["span_id"] if p else None,
            name=name,
            kind=kind,
            start_ns=self.now(),
        )
        capture = self.capture_content if capture_content is None else capture_content
        return Span(self, rec, attributes or {}, capture)

    def _enqueue(self, rec: SpanRecord) -> None:
        self.stats["ended"] += 1
        if len(self.queue) >= self.max_queue:
            self.stats["dropped_full"] += 1
            return
        self.queue.append(rec)

    async def flush(self) -> None:
        """Publish everything queued, one request set per tenant. Never raises."""
        pending, self.queue = self.queue, []
        if not pending:
            return
        if self.publish is None:
            self.stats["dropped_publish"] += len(pending)
            return
        by_tenant: dict[str, list[SpanRecord]] = {}
        for s in pending:
            t = s.attributes.get("aura.tenant_id")
            if not isinstance(t, str) or not t:
                self.stats["dropped_no_tenant"] += 1
                continue
            by_tenant.setdefault(t, []).append(s)
        for tenant, spans in by_tenant.items():
            payloads, oversized = encode_requests(spans, service=self.service)
            self.stats["dropped_oversized"] += oversized
            for p in payloads:
                try:
                    r = self.publish(SUBJECT, p, {PROJECT_HEADER: tenant})
                    if r is not None:
                        await r
                    self.stats["published"] += 1
                except Exception:
                    self.stats["dropped_publish"] += 1
