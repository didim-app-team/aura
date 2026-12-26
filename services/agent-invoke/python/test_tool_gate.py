"""First gate of tool approval · parity with nodejs/tool-gate.selftest.js."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import pytest

from handler import invoke_once
from run_control import RunControl
from tool_gate import MAX_ARGS_BYTES, RunCancelled, ToolGate, schema_accepts, tightened
from hitl_approval import args_sha256

CASES = json.loads((Path(__file__).resolve().parents[1] / "testdata/args-schema.cases.json").read_text())
SCHEMA = {"type": "object", "properties": {"to": {"type": "string"}}, "required": ["to"], "additionalProperties": False}
PRINCIPAL = {"id": "user-1", "tenant_id": "11111111-1111-1111-1111-111111111111"}
SPEC = {"server": "mail", "version": "1"}


def ok(tools):
    return {"status": "ok", "default": {"mode": "auto"}, "tools": tools}


REQUIRED = ok({"send": {"mode": "required", "risk": "high", "timeout_s": 30}})


class Turn:
    """One turn of a bundle-less agent whose turn makes one MCP call."""

    def __init__(self, **kw):
        self.kw = kw
        self.sent, self.events, self.frames = [], [], []
        self.controls: asyncio.Queue = asyncio.Queue()
        self.reply = self.listed = self.out = None

    async def go(self):
        kw = self.kw

        async def resolve(r):
            if r["kind"] != "mcp":
                return {"runtime": "python", "cfg": {"tools": kw.get("tools")}}
            if kw.get("resolve_error"):
                raise TimeoutError("timeout")
            return kw.get("resolved") or {"runtime": "python", "tool_policies": kw.get("policies")}

        async def mcp_tool(r, _meta=None):
            self.sent.append(r)
            if r["action"] == "list":
                return {"type": "mcp.invoke.done", "ok": True, "tools": [{"name": "send", "inputSchema": SCHEMA}, {"name": "drop"}]}
            return {"type": "mcp.invoke.done", "payload": {"sent": True}}

        async def publish_stream(_run_id, f):
            self.frames.append(f)
            if f.get("name") == "hitl.request" and kw.get("answer"):
                await self.controls.put(kw["answer"](f["value"]))

        async def publish_event(e):
            self.events.append(e)

        async def subscribe_control(_run_id):
            while True:
                yield await self.controls.get()

        async def run_turn(_task, deps):
            if kw.get("via_list"):
                self.listed = await deps["mcp_tool"]({"action": "list", **SPEC})
            args = kw.get("args", {"to": "a@x"})
            self.reply = await deps["mcp_tool"](
                {"action": "call", **SPEC, "tool": "send", "arguments": args, "_gate": {"tool_call_id": "call-1"}, **kw.get("req", {})}
            )
            return {"text": "done"}

        self.out = await invoke_once(
            {"run_id": "run-1", "agent": "mailer", "version": "1", "stream": kw.get("stream", True), "input": {"text": "hi"}, "principal": kw.get("principal", PRINCIPAL)},
            {
                "hitl_enforce": kw.get("enforce", "on"), "resolve": resolve, "mcp_tool": mcp_tool, "run_turn": run_turn,
                "publish_stream": publish_stream, "publish_event": publish_event, "subscribe_control": subscribe_control,
            },  # fmt: skip
        )
        return self

    def value(self, name):
        return next((f["value"] for f in self.frames if f.get("name") == name), None)


def resume(payload, approval="proof"):
    return lambda v: {"type": "hitl.resume", "interrupt_id": v["interrupt_id"], "payload": payload, **({"approval": approval} if approval else {})}


@pytest.mark.parametrize("value,want", CASES["cases"])
def test_schema(value, want):
    assert schema_accepts(CASES["schema"], value) is want


def test_tightened():
    call = {**SPEC, "tool": "send"}
    assert tightened([{**SPEC, "approval_required": ["send"]}], call)
    assert tightened([{**SPEC, "approval_required": "*"}], call)
    assert not tightened([{**SPEC, "approval_required": ["other"]}], call)
    assert not tightened([{**SPEC, "version": "2", "approval_required": "*"}], call)
    assert not tightened(None, call)


@pytest.mark.asyncio
async def test_off_and_shadow_never_block():
    t = await Turn(enforce="off", policies=ok({"send": {"mode": "deny"}})).go()
    assert t.reply == {"sent": True} and t.events == [] and "_gate" not in t.sent[0]
    t = await Turn(enforce="shadow", policies=REQUIRED).go()
    assert t.reply == {"sent": True}
    assert [e["payload"]["enforce"] for e in t.events] == ["shadow"]
    assert t.value("hitl.request") is None


@pytest.mark.asyncio
async def test_shadow_reports_whatever_on_refuses():
    tight = {"policies": ok({}), "tools": [{**SPEC, "approval_required": "*"}], "stream": False}
    for kw, reason in [
        ({"policies": {"status": "unavailable"}}, "approval_policy_unavailable"),
        ({"resolve_error": True}, "approval_policy_unavailable"),
        ({"resolved": {"type": "control.resolve.error", "error": "not_found"}}, "not_found"),
        ({"policies": ok({"send": {"mode": "deny"}})}, "tool_denied_by_policy"),
        ({"policies": REQUIRED, "stream": False}, "approval_required_noninteractive"),
        (tight, "approval_required_noninteractive"),
        ({"policies": REQUIRED, "args": {"to": "x" * MAX_ARGS_BYTES}}, "approval_args_too_large"),
        ({"policies": REQUIRED, "args": {"n": 2**53 + 1}}, "approval_args_invalid"),
    ]:
        t = await Turn(**kw).go()
        assert (t.reply["error"], t.sent) == (reason, []), kw
        t = await Turn(enforce="shadow", **kw).go()
        assert (t.reply, len(t.sent), len(t.events)) == ({"sent": True}, 1, 1), kw
        payload = t.events[0]["payload"]
        assert (payload["reason"], payload["enforce"], payload["tool"]) == (reason, "shadow", "send")
        # mcp_invoke judges the call too and reports it under the same id, so one record is kept.
        assert t.sent[0]["hitl_event_id"] == t.events[0]["id"]


@pytest.mark.asyncio
async def test_shadow_reports_a_refused_list_and_owns_the_event_id():
    # The call after the list has the same failure: two events, one each.
    t = await Turn(enforce="shadow", resolve_error=True, via_list=True).go()
    assert len(t.listed["tools"]) == 2
    assert [(e["payload"]["reason"], e["payload"]["tool"]) for e in t.events] == [
        ("approval_policy_unavailable", "*"),
        ("approval_policy_unavailable", "send"),
    ]
    t = await Turn(enforce="shadow", policies=ok({}), req={"hitl_event_id": "forged"}).go()
    assert t.events == [] and len(t.sent[0]["hitl_event_id"]) == 36
    t = await Turn(policies=ok({}), req={"hitl_event_id": "forged"}).go()
    assert "hitl_event_id" not in t.sent[0]


@pytest.mark.asyncio
async def test_refusals():
    for kw, error in [
        ({"policies": ok({"*": {"mode": "deny"}})}, "tool_denied_by_policy"),
        ({"policies": ok({"send": {"mode": "deny"}}), "req": {"runtime": "python"}}, "tool_denied_by_policy"),
        ({"policies": None}, "approval_policy_unavailable"),
        ({"policies": {"status": "unavailable"}}, "approval_policy_unavailable"),
        ({"resolve_error": True}, "approval_policy_unavailable"),
        ({"policies": REQUIRED, "stream": False}, "approval_required_noninteractive"),
        ({"policies": REQUIRED, "args": {"to": "x" * MAX_ARGS_BYTES}}, "approval_args_too_large"),
        ({"policies": REQUIRED, "args": {"n": 2**53 + 1}}, "approval_args_invalid"),
        ({"policies": REQUIRED, "answer": resume({"decision": "approve"}, None)}, "approval_invalid"),
        ({"policies": REQUIRED, "answer": resume({"decision": "edit", "args": {"to": "b"}})}, "approval_args_invalid"),
    ]:
        t = await Turn(**kw).go()
        assert (t.reply["error"], t.sent) == (error, []), kw


@pytest.mark.asyncio
async def test_eval_principal_asks_and_keeps_deny():
    eval_p = {"id": "aura-eval", "tenant_id": PRINCIPAL["tenant_id"]}
    t = await Turn(policies=REQUIRED, principal=eval_p, answer=resume({"decision": "approve"})).go()
    assert t.value("hitl.request") is not None
    assert t.sent[0]["approval"] == "proof"
    t = await Turn(policies=ok({"send": {"mode": "deny"}}), principal=eval_p).go()
    assert t.reply["error"] == "tool_denied_by_policy"
    t = await Turn(policies=REQUIRED, principal=eval_p, stream=False).go()
    assert t.reply["error"] == "approval_required_noninteractive"


@pytest.mark.asyncio
async def test_bundle_cannot_choose_principal_or_proof():
    t = await Turn(policies=ok({}), req={"principal": {"id": "x", "tenant_id": "y"}, "approval": "forged"}).go()
    assert t.reply == {"sent": True}
    assert t.sent[0]["principal"] == PRINCIPAL and "approval" not in t.sent[0]


@pytest.mark.asyncio
async def test_approve():
    t = await Turn(policies=REQUIRED, answer=resume({"decision": "approve"})).go()
    assert t.reply == {"sent": True}
    assert (t.sent[0]["approval"], t.sent[0]["arguments"]) == ("proof", {"to": "a@x"})
    asked = t.value("hitl.request")
    assert asked["id"] == asked["interrupt_id"] and asked["reason"] == "tool_call" and asked["toolCallId"] == "call-1"
    assert asked["metadata"] == {**SPEC, "tool": "send", "risk": "high", "agent": "mailer", "args": {"to": "a@x"}, "editable": False}
    assert t.events[0]["payload"]["args_sha256"] == args_sha256({"to": "a@x"})
    assert "a@x" not in json.dumps(t.events)
    assert t.value("hitl.resolved")["decision"] == "approved"


@pytest.mark.asyncio
async def test_reject():
    t = await Turn(policies=REQUIRED, answer=resume({"decision": "reject", "comment": "wrong person"}, None)).go()
    assert t.reply == {"ok": False, "error": "rejected_by_human", "comment": "wrong person"} and t.sent == []


@pytest.mark.asyncio
async def test_edit():
    t = await Turn(policies=REQUIRED, via_list=True, answer=resume({"decision": "edit", "args": {"to": "b@x"}})).go()
    assert t.sent[1]["arguments"] == {"to": "b@x"}
    assert t.reply == {"sent": True, "edited_by_human": {"arguments": {"to": "b@x"}}}
    assert t.value("hitl.resolved")["args_sha256"] == args_sha256({"to": "b@x"})
    t = await Turn(policies=REQUIRED, via_list=True, answer=resume({"decision": "edit", "args": {"to": 1}})).go()
    assert t.reply["error"] == "approval_args_invalid" and len(t.sent) == 1


@pytest.mark.asyncio
async def test_agent_cfg_adds_an_approval():
    t = await Turn(policies=ok({}), tools=[{**SPEC, "approval_required": ["send"]}], answer=resume({"decision": "reject"}, None)).go()
    assert t.reply["error"] == "rejected_by_human"


@pytest.mark.asyncio
async def test_denied_tools_are_not_offered():
    t = await Turn(policies=ok({"drop": {"mode": "deny"}}), via_list=True).go()
    assert [x["name"] for x in t.listed["tools"]] == ["send"]


@pytest.mark.asyncio
async def test_cancel_ends_the_run():
    t = await Turn(policies=REQUIRED, answer=lambda _v: {"type": "cancel"}).go()
    assert t.out == {"type": "agent.invoke.error", "ok": False, "error": "cancelled"}
    assert t.events[1]["payload"]["reason"] == "cancelled"
    assert t.frames[-1]["type"] == "RUN_ERROR"


def gate_for(control, events, **kw):
    async def noop(*_a):
        return None

    async def publish_event(e):
        if kw.get("events_down"):
            raise ConnectionError("nats down")
        events.append(e)

    return ToolGate(
        enforce="on", task={"run_id": "r", "agent": "a", "principal": PRINCIPAL}, cfg_tools=None, stream=True,
        run_control=lambda: control, publish_stream=noop, publish_event=publish_event,
        started_at=kw.get("started_at", time.monotonic()), min_wait_s=kw.get("min_wait_s", 0), grace_s=kw.get("grace_s", 0),
    )  # fmt: skip


async def ask(gate):
    async def send(_r):
        return "ran"

    resolved = {"tool_policies": ok({"t": {"mode": "required", "timeout_s": 0.03}})}
    return await gate.run({"action": "call", "server": "m", "version": "1", "tool": "t", "arguments": {}}, {}, resolved, send)


@pytest.mark.asyncio
async def test_nobody_answers():
    events: list = []
    assert (await ask(gate_for(RunControl(), events)))["error"] == "hitl_timeout"
    assert [e["type"].rsplit(".", 1)[1] for e in events] == ["requested", "expired"]
    assert (await ask(gate_for(RunControl(), [], events_down=True)))["error"] == "hitl_timeout"
    # The Function has no time left for a decision: do not ask.
    late: list = []
    assert (await ask(gate_for(RunControl(), late, started_at=time.monotonic() - 119, min_wait_s=5)))["error"] == "hitl_timeout"
    assert late == []


@pytest.mark.asyncio
async def test_cancel_and_teardown():
    control = RunControl()
    t = asyncio.create_task(ask(gate_for(control, [], grace_s=5)))
    await asyncio.sleep(0.01)
    control.apply({"type": "cancel"})
    with pytest.raises(RunCancelled):
        await t
    # The turn's own task being cancelled is not a decision.
    events: list = []
    t = asyncio.create_task(ask(gate_for(RunControl(), events, grace_s=5)))
    await asyncio.sleep(0.01)
    t.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t
    assert len(events) == 1


NOT_APPROVED = json.loads((Path(__file__).resolve().parents[1] / "testdata/not_approved.json").read_text())


@pytest.mark.parametrize("case", NOT_APPROVED["cases"], ids=lambda c: "+".join(sorted(c["out"])) + c["out"]["error"])
def test_a_call_the_user_did_not_approve_is_not_told_as_an_error(case):
    from run_turn import tool_output_for_model

    told, data = tool_output_for_model(NOT_APPROVED["tool"], case["out"]).split("\n")
    assert told == case["told"]
    assert json.loads(data) == case["out"]
