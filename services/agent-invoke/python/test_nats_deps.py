"""Trace context rides NATS headers only (agent-observability-phoenix.md §2)."""

from __future__ import annotations

import json

import pytest

from nats_deps import create_nats_deps

TP = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"


class FakeNc:
    def __init__(self):
        self.requests, self.published = [], []

    async def request(self, subject, data, timeout=None, headers=None):
        self.requests.append({"subject": subject, "data": data, "headers": headers})

        class Msg:
            data = b'{"ok": true}'

        return Msg()

    async def publish(self, subject, data, headers=None):
        self.published.append({"subject": subject, "data": data, "headers": headers})


@pytest.mark.asyncio
async def test_mcp_tool_traceparent_header_and_span_publish():
    nc = FakeNc()

    async def connect(*_a, **_k):
        return nc

    deps = await create_nats_deps(servers="nats://x:4222", connect=connect)
    await deps["mcp_tool"]({"server": "s", "tool": "t"}, {"traceparent": TP})
    assert nc.requests[0]["subject"] == "aura.rpc.mcp.tool"
    assert nc.requests[0]["headers"] == {"traceparent": TP}
    assert "traceparent" not in json.loads(nc.requests[0]["data"])
    await deps["mcp_tool"]({"server": "s", "tool": "t"})
    assert nc.requests[1]["headers"] is None

    await deps["publish_spans"]("aura.otel.traces", b"\x01", {"x-project-name": "t1"})
    assert nc.published[0] == {"subject": "aura.otel.traces", "data": b"\x01", "headers": {"x-project-name": "t1"}}
