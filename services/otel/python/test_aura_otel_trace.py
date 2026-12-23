import asyncio
import itertools
import json
import pathlib

import pytest

import aura_otel_trace as t

FIX = pathlib.Path(__file__).resolve().parent.parent / "testdata"
CTX = {"aura.tenant_id": "tenant-a", "aura.session_id": "s", "aura.run_id": "r"}


def fixture_spans():
    fx = json.loads((FIX / "otlp-spans.json").read_text())
    spans = [
        t.SpanRecord(
            trace_id=s["traceId"],
            span_id=s["spanId"],
            parent_span_id=s["parentSpanId"],
            name=s["name"],
            kind=s["kind"],
            start_ns=int(s["startNs"]),
            end_ns=int(s["endNs"]),
            attributes=s["attributes"],
            events=[{"time_ns": int(e["timeNs"]), "name": e["name"], "attributes": e["attributes"]} for e in s["events"]],
            status=s["status"],
        )
        for s in fx["spans"]
    ]
    return fx["service"], spans


def ids():
    n = itertools.count(1)
    return (lambda: "ab" * 16, lambda: f"{next(n):016x}")


def test_encoder_matches_shared_fixture_bytes():
    service, spans = fixture_spans()
    payloads, oversized = t.encode_requests(spans, service=service)
    assert oversized == 0 and len(payloads) == 1
    assert payloads[0] == (FIX / "otlp-spans.bin").read_bytes()


def test_traceparent():
    tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    assert t.parse_traceparent(tp) == {"trace_id": "4bf92f3577b34da6a3ce929d0e0e4736", "span_id": "00f067aa0ba902b7", "flags": 1}
    assert t.parse_traceparent(f" {tp.upper()} ")["span_id"] == "00f067aa0ba902b7"
    for bad in (None, "", "garbage", "01" + tp[2:], "00-" + "0" * 32 + "-00f067aa0ba902b7-01", tp[:36] + "0" * 16 + "-01"):
        assert t.parse_traceparent(bad) is None, bad
    assert t.format_traceparent("4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7") == tp


def test_batches_respect_span_and_byte_limits():
    _, (base, _) = fixture_spans()
    many = [t.SpanRecord(**{**base.__dict__, "span_id": f"{i:016x}"}) for i in range(130)]
    assert len(t.encode_requests(many)[0]) == 3
    big = t.SpanRecord(**{**base.__dict__, "attributes": {**base.attributes, "input.value": "x" * 200 * 1024}})
    payloads, _ = t.encode_requests([big] * 4)
    assert len(payloads) == 2 and all(len(p) <= t.MAX_BATCH_BYTES for p in payloads)
    huge = t.SpanRecord(**{**base.__dict__, "attributes": {"input.value": "x" * 600 * 1024}})
    assert t.encode_requests([huge, base])[1] == 1


def test_tracer_parents_sanitizes_and_publishes_per_tenant():
    sent = []
    tr = t.Tracer(lambda s, p, h: sent.append((s, p, h)), ids=ids(), service="svc")
    root = tr.start_span("agent.run", parent="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", attributes=CTX)
    assert root.trace_id == "4bf92f3577b34da6a3ce929d0e0e4736"
    child = tr.start_span("tool", parent=root, attributes={**CTX, "aura.mcp.tool": "search", "api_key": "sk-secretsecret", "input.value": "hi"})
    assert child.traceparent() == f"00-4bf92f3577b34da6a3ce929d0e0e4736-{child.span_id}-01"
    child.set_error(RuntimeError("boom"))
    child.end()
    child.end()
    root.end()
    tr.start_span("x", attributes={**CTX, "aura.tenant_id": "tenant-b"}).end()
    tr.start_span("no-tenant", attributes={"aura.run_id": "r"}).end()
    assert sent == []
    asyncio.run(tr.flush())
    assert sorted((s, h["x-project-name"]) for s, _, h in sent) == [("aura.otel.traces", "tenant-a"), ("aura.otel.traces", "tenant-b")]
    a = next(p for _, p, h in sent if h["x-project-name"] == "tenant-a")
    assert b"aura.mcp.tool" in a and b"boom" in a and b"RuntimeError" in a
    assert b"api_key" not in a and b"sk-secret" not in a and b"input.value" not in a
    assert tr.stats["dropped_no_tenant"] == 1 and tr.stats["ended"] == 4


def test_content_opt_in_is_redacted():
    sent = []
    tr = t.Tracer(lambda s, p, h: sent.append(p), ids=ids(), capture_content=True)
    tr.start_span("llm", attributes={**CTX, "input.value": "token Bearer abc.def"}).end()
    asyncio.run(tr.flush())
    assert b"input.value" in sent[0] and b"***" in sent[0] and b"abc.def" not in sent[0]


def test_bounded_queue_and_publish_failures_never_raise():
    tr = t.Tracer(max_queue=2, ids=ids())
    for _ in range(5):
        tr.start_span("s", attributes=CTX).end()
    assert tr.stats["dropped_full"] == 3 and len(tr.queue) == 2
    asyncio.run(tr.flush())
    assert tr.stats["dropped_publish"] == 2

    async def down(*_):
        raise ConnectionError("nats down")

    boom = t.Tracer(down, ids=ids())
    boom.start_span("s", attributes=CTX).end()
    asyncio.run(boom.flush())
    assert boom.stats["dropped_publish"] == 1


@pytest.mark.parametrize("value", [True, 3, 2.5, "s"])
def test_scalar_attribute_types_roundtrip_through_encoder(value):
    rec = t.SpanRecord("ab" * 16, "cd" * 8, None, "n", 1, 1, 2, {"k": value})
    assert t.encode_span(rec)
