"""pytest — Chat History transcript parts (parity with nodejs/transcript-parts.selftest.js)."""

from __future__ import annotations

import pytest

from ag_ui_emit import AgUiPublisher
from transcript_parts import FIELD_MAX_CHARS, TranscriptCollector


@pytest.mark.asyncio
async def test_parts_from_publisher_text_tool_a2ui_in_order():
    col = TranscriptCollector()

    async def raw(_rid, ev):
        col.consume(ev)

    pub = AgUiPublisher(raw, run_id="r1")
    a2 = [
        {"surfaceUpdate": {"surfaceId": "s1", "components": [{"id": "t", "component": {"Table": {}}}]}},
        {"dataModelUpdate": {"surfaceId": "s1", "contents": []}},
    ]
    await pub.publish("r1", {"type": "run.started"})
    await pub.publish("r1", {"type": "token", "text": "서울 "})
    await pub.publish("r1", {"type": "token", "text": "날씨입니다."})
    await pub.publish("r1", {"type": "tool.started", "tool": "weather", "tool_call_id": "c1", "args": {"city": "서울"}})
    await pub.publish("r1", {"type": "tool.finished", "tool_call_id": "c1", "result": {"temp": 3}})
    await pub.publish("r1", {"type": "a2ui", "messages": [a2[0]]})
    await pub.publish("r1", {"type": "a2ui", "messages": [a2[1]]})
    await pub.publish("r1", {"type": "token", "text": "표를 확인하세요."})
    await pub.publish("r1", {"type": "run.completed"})

    parts = col.snapshot()
    assert [p["type"] for p in parts] == ["text", "tool-call", "a2ui", "text"]
    assert parts[0]["text"] == "서울 날씨입니다."
    assert parts[1]["toolName"] == "weather"
    assert parts[1]["result"] == {"temp": 3}
    assert parts[1]["status"] == "complete"
    assert parts[2]["messages"] == a2
    assert parts[3]["text"] == "표를 확인하세요."


def test_tool_error_and_long_result_capped():
    col = TranscriptCollector()
    col.consume({"type": "TOOL_CALL_START", "toolCallId": "x", "toolCallName": "search"})
    col.consume({"type": "TOOL_CALL_RESULT", "toolCallId": "x", "content": "y" * (FIELD_MAX_CHARS + 5), "error": "boom"})
    [p] = col.snapshot()
    assert p["status"] == "error"
    assert len(p["result"]) == FIELD_MAX_CHARS
    assert p["truncated"] is True


def test_oversized_a2ui_is_omitted_text_kept():
    col = TranscriptCollector()
    col.consume({"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "hi"})
    col.consume({"type": "CUSTOM", "name": "a2ui", "value": {"messages": [{"big": "z" * (300 * 1024)}]}})
    assert col.snapshot() == [
        {"type": "text", "text": "hi"},
        {"type": "a2ui", "messages": [], "omitted": True},
    ]


def test_ignored_events_and_empty_text():
    col = TranscriptCollector()
    col.consume({"type": "STATE_SNAPSHOT", "snapshot": {}})
    col.consume({"type": "CUSTOM", "name": "hitl.request", "value": {}})
    col.consume({"type": "TEXT_MESSAGE_START", "messageId": "e"})
    assert col.snapshot() == []
