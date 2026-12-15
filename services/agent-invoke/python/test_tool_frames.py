"""pytest — MCP tool stream frames carry a paired id, args and the real result (AG-UI TOOL_CALL_*)."""

from __future__ import annotations

import json

import pytest

from ag_ui_emit import AgUiPublisher
from run_turn import TOOL_RESULT_MAX_CHARS, _bind_mcp_plain, tool_call_frames, tool_result_content

SPEC = {"name": "weather", "server": "weather", "version": "1.0.0"}
PRINCIPAL = {"id": "u", "tenant_id": "t"}


async def _run_plain(out):
    frames: list[dict] = []

    async def publish(_rid, frame):
        frames.append(frame)

    async def mcp_tool(_req):
        return out

    tool = _bind_mcp_plain(mcp_tool, PRINCIPAL, publish, "run-1", True, SPEC)
    await tool["invoke"]({"latitude": 37.5, "longitude": 127.0})
    return frames


@pytest.mark.asyncio
async def test_started_and_finished_share_id_with_args_and_result():
    frames = await _run_plain({"ok": True, "result": {"temperature": 7.7}})
    started, finished = frames
    assert started["type"] == "tool.started" and finished["type"] == "tool.finished"
    assert started["tool_call_id"] and started["tool_call_id"] == finished["tool_call_id"]
    assert started["args"] == {"latitude": 37.5, "longitude": 127.0}
    assert "7.7" in finished["result"]
    assert "error" not in finished


@pytest.mark.asyncio
async def test_failed_tool_marks_error():
    frames = await _run_plain({"ok": False, "error": "upstream_timeout"})
    assert frames[1]["error"] == "upstream_timeout"
    assert "upstream_timeout" in frames[1]["result"]


def test_result_content_is_capped():
    s = tool_result_content({"blob": "x" * (TOOL_RESULT_MAX_CHARS * 2)})
    assert len(s) <= TOOL_RESULT_MAX_CHARS + 1 and s.endswith("…")
    assert tool_result_content("plain") == "plain"


def test_tool_call_frames_new_id_per_call():
    a, _ = tool_call_frames("t", "s", {})
    b, _ = tool_call_frames("t", "s", {})
    assert a["tool_call_id"] != b["tool_call_id"]


@pytest.mark.asyncio
async def test_emitter_pairs_end_and_result_with_start():
    events: list[dict] = []

    async def raw(_rid, ev):
        events.append(ev)

    ag = AgUiPublisher(raw, run_id="run-1")
    # Frames without an id (older emit sites) must still close the open call.
    await ag.publish("run-1", {"type": "tool.started", "tool": "weather"})
    await ag.publish("run-1", {"type": "tool.finished", "tool": "weather", "result": json.dumps({"t": 1})})
    start = next(e for e in events if e["type"] == "TOOL_CALL_START")
    end = next(e for e in events if e["type"] == "TOOL_CALL_END")
    res = next(e for e in events if e["type"] == "TOOL_CALL_RESULT")
    assert end["toolCallId"] == start["toolCallId"] == res["toolCallId"]
    assert res["content"] == json.dumps({"t": 1})


@pytest.mark.asyncio
async def test_emitter_forwards_args_and_error():
    events: list[dict] = []

    async def raw(_rid, ev):
        events.append(ev)

    ag = AgUiPublisher(raw, run_id="run-1")
    started, finished = tool_call_frames("weather", "weather", {"q": 1})
    await ag.publish("run-1", started)
    await ag.publish("run-1", finished({"ok": False, "error": "boom"}))
    args = next(e for e in events if e["type"] == "TOOL_CALL_ARGS")
    res = next(e for e in events if e["type"] == "TOOL_CALL_RESULT")
    assert json.loads(args["delta"]) == {"q": 1}
    assert res["error"] == "boom"
