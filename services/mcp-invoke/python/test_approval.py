"""Second check of tool approval (hitl-approval.md §5) through the real handler · parity with approval.selftest.js."""

from __future__ import annotations

import base64
import json
import time
import uuid

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from handler import invoke_tool_once
from hitl_approval import JtiCache, args_sha256, public_keys

KEY = Ed25519PrivateKey.generate()
PUBLIC = base64.b64encode(KEY.public_key().public_bytes_raw()).decode()
PRINCIPAL = {"id": "user-1", "tenant_id": "11111111-1111-1111-1111-111111111111"}


def b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def proof(**over):
    iat = int(time.time())
    claims = {
        "v": 1, "kid": next(iter(public_keys(PUBLIC))), "tid": PRINCIPAL["tenant_id"], "server": "mail", "version": "1",
        "tool": "send", "args_sha256": args_sha256({"to": "a"}), "decision": "approve", "iat": iat, "exp": iat + 120,
        "jti": str(uuid.uuid4()), **over,
    }  # fmt: skip
    body = b64url(json.dumps(claims).encode())
    return f"{body}.{b64url(KEY.sign(body.encode()))}"


async def call(enforce="on", mode="required", policies=None, jti=None, **req):
    ran, events = [], []

    async def resolve(_r):
        return {"runtime": "python", "cfg": {}, "tool_policies": policies or {"status": "ok", "tools": {"send": {"mode": mode}}}}

    async def run_tool(ctx):
        ran.append(ctx)
        return {"sent": True}

    async def list_tools(_ctx):
        return {"tools": [{"name": "send"}]}

    async def publish_event(e):
        events.append(e)

    out = await invoke_tool_once(
        {"server": "mail", "version": "1", "tool": "send", "arguments": {"to": "a"}, "principal": PRINCIPAL, **req},
        {
            "hitl_enforce": enforce, "hitl_public_keys": PUBLIC, "jti": jti or JtiCache(), "resolve": resolve,
            "run_tool": run_tool, "list_tools": list_tools, "publish_event": publish_event,
        },  # fmt: skip
    )
    return out.get("error"), len(ran), events


@pytest.mark.asyncio
async def test_needs_a_proof():
    error, ran, events = await call()
    assert (error, ran) == ("approval_required", 0)
    assert events[0]["type"] == "aura.events.mcp.tool.approval_denied"
    assert events[0]["payload"]["reason"] == "approval_required"


@pytest.mark.asyncio
async def test_proof_runs_once():
    jti, approval = JtiCache(), proof()
    assert (await call(jti=jti, approval=approval))[:2] == (None, 1)
    assert (await call(jti=jti, approval=approval))[:2] == ("approval_invalid", 0)


@pytest.mark.asyncio
async def test_refusals():
    assert (await call(approval=proof(), arguments={"to": "b"}))[:2] == ("approval_invalid", 0)
    assert (await call(approval=proof(tid="other")))[:2] == ("approval_invalid", 0)
    assert (await call(mode="deny", approval=proof()))[:2] == ("tool_denied_by_policy", 0)
    assert (await call(policies={"status": "unavailable"}))[:2] == ("approval_policy_unavailable", 0)


@pytest.mark.asyncio
async def test_not_blocked():
    assert (await call(mode="auto"))[:2] == (None, 1)
    assert (await call(action="list"))[0] is None
    assert await call(enforce="off") == (None, 1, [])
    error, ran, events = await call(enforce="shadow")
    assert (error, ran, events[0]["payload"]["enforce"]) == (None, 1, "shadow")
    # Also one that claims to come from a run.
    error, ran, events = await call(enforce="shadow", run_id="run-1", policies={"status": "unavailable"})
    assert (error, ran, len(events)) == (None, 1, 1)
    assert (events[0]["payload"]["run_id"], events[0]["payload"]["reason"]) == ("run-1", "approval_policy_unavailable")


@pytest.mark.asyncio
async def test_event_id_of_agent_invoke():
    # The id of agent_invoke's own report: the stream and the audit table keep one of the two.
    event_id = "019b0000-0000-7000-8000-000000000001"
    assert (await call(enforce="shadow", run_id="run-1", hitl_event_id=event_id))[2][0]["id"] == event_id
    assert len((await call(enforce="shadow", hitl_event_id="not an id"))[2][0]["id"]) == 36
    # Nobody can hide a refusal behind another event.
    assert (await call(hitl_event_id=event_id))[2][0]["id"] != event_id
