"""TDD: aura.control.<run_id> cancel / HITL / tool_result."""

from __future__ import annotations

import asyncio

import pytest

from run_control import RunControl, build_control_subject, pump_control


def test_build_control_subject():
    assert build_control_subject("abc") == "aura.control.abc"
    with pytest.raises(ValueError):
        build_control_subject("a.b")
    with pytest.raises(ValueError):
        build_control_subject("a*")


@pytest.mark.asyncio
async def test_cancel_and_hitl_resume():
    ctl = RunControl()
    assert ctl.apply({"type": "cancel"}) == "cancel"
    assert ctl.cancelled is True
    with pytest.raises(asyncio.CancelledError):
        ctl.raise_if_cancelled()

    ctl2 = RunControl()

    async def waiter():
        return await ctl2.wait_hitl("i1", timeout_s=1.0)

    task = asyncio.create_task(waiter())
    await asyncio.sleep(0.01)
    assert ctl2.apply({"type": "hitl.resume", "interrupt_id": "i1", "payload": {"ok": True}}) == (
        "hitl.resume"
    )
    got = await task
    assert got["payload"]["ok"] is True


@pytest.mark.asyncio
async def test_tool_result_and_a2ui_and_pump():
    ctl = RunControl()
    assert ctl.apply({"type": "tool_result", "toolCallId": "c1", "result": 7}) == "tool_result"
    assert ctl.tool_results["c1"] == 7
    assert ctl.apply({"type": "a2ui.action", "surfaceId": "s1"}) == "a2ui.action"
    assert ctl.a2ui_actions[0]["surfaceId"] == "s1"

    async def subscribe(_subject):
        yield {"type": "tool_result", "toolCallId": "x", "result": 1}
        yield {"type": "cancel"}

    await pump_control(run_id="r1", subscribe=subscribe, control=ctl)
    assert ctl.cancelled is True
    assert ctl.tool_results["x"] == 1


@pytest.mark.asyncio
async def test_hitl_timeout():
    ctl = RunControl()
    with pytest.raises(TimeoutError):
        await ctl.wait_hitl("missing", timeout_s=0.05)
