"""Current time in the system prompt (parity: nodejs/turn-time.selftest.js)."""

import json
import re
from datetime import datetime
from pathlib import Path

import pytest

from handler import invoke_once
from run_turn import compose_system_prompt
from turn_time import date_table, format_turn_time, turn_time

FIXTURE = json.loads((Path(__file__).parent.parent / "testdata" / "turn_time.json").read_text())
NOW = FIXTURE["now"]


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: repr(c["asked"]))
def test_shared_cases(case, monkeypatch):
    monkeypatch.delenv("AURA_DEFAULT_TIMEZONE", raising=False)
    if case.get("env"):
        monkeypatch.setenv("AURA_DEFAULT_TIMEZONE", case["env"])
    got = turn_time({"forwardedProps": {"timezone": case["asked"]}}, datetime.fromisoformat(NOW.replace("Z", "+00:00")))
    assert got == {"now": NOW, "timezone": case["timezone"]}
    if case.get("text"):
        assert format_turn_time(got["now"], got["timezone"]) == case["text"]


@pytest.mark.parametrize("case", FIXTURE["tables"], ids=lambda c: c["why"])
def test_date_table(case):
    rows = date_table(case["now"], case["timezone"]).split("\n")
    assert len(rows) == 5 + 4 * 7
    assert [rows[i].split(":")[0] for i in (5, 12, 19, 26)] == FIXTURE["week_order"]
    assert [line for line in case["lines"] if line not in rows] == []


def test_block_is_last_after_memory():
    p = compose_system_prompt("x", ["a"], {"notes": "old note"}, now=NOW, timezone="Asia/Seoul")
    assert "old note\n\n[Current time]\n2026-12-25 (Friday) 00:42, Asia/Seoul (UTC+09:00)\n어제: 2026-12-24\n오늘: 2026-12-25\n" in p
    assert "\n지난주 일요일: 2026-12-20\nUse this for" in p
    assert p.endswith("Never guess the date.")


@pytest.mark.asyncio
async def test_handler_gives_the_agent_and_its_sub_agent_the_same_time():
    prompts = []

    def create_agent(args):
        class Agent:
            async def invoke(self, _payload):
                prompts.append(args["system_prompt"])
                for t in args["tools"]:
                    if t["name"] == "subagent_child":
                        await t["invoke"]({"text": "go"})
                return {"content": "ok"}

        return Agent()

    async def resolve(req):
        subs = [{"name": "child", "version": "1"}] if req["name"] == "root" else []
        return {"runtime": "python", "cfg": {"tools": [], "sub_agents": subs}}

    task = {
        "run_id": "run-time",
        "agent": "root",
        "version": "1",
        "stream": False,
        "input": {"text": "hi"},
        "forwardedProps": {"timezone": "America/New_York"},
        "principal": {"id": "u", "tenant_id": "11111111-1111-1111-1111-111111111111"},
    }
    out = await invoke_once(task, {"resolve": resolve, "create_agent": create_agent})
    assert out["ok"] is True
    assert len(prompts) == 2
    blocks = [p[p.index("[Current time]") :] for p in prompts]
    assert re.match(
        r"\[Current time\]\n\d{4}-\d\d-\d\d \(\w+day\) \d\d:\d\d, America/New_York \(UTC-0[45]:00\)\n", blocks[0]
    )
    assert blocks[1] == blocks[0]
