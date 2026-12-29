"""Answer sources (deploy/docs/chat-answer-sources.md). Parity with nodejs/answer-sources.selftest.js."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import answer_sources
from answer_sources import SOURCES_PROMPT, SourceCollector, claims_sources, safe_url, strip_history_markers
from run_turn import run_agent_turn
from test_run_errors import Gateway, answer, call_tools, run
from transcript_parts import PARTS_MAX_BYTES, TranscriptCollector

FIXTURE = json.loads((Path(__file__).parent.parent / "testdata" / "answer_sources.json").read_text(encoding="utf-8"))
SEARCH = [{"server": "tavily", "version": "1", "name": "tavily-search"}]
FOUND = {
    "web": "found",
    "internal": "not_searched",
    "sources": [{"n": 1, "kind": "web", "title": "보고서", "publisher": None, "published_at": None, "url": "https://example.com/r"}],
}
NONE = {"web": "not_searched", "internal": "not_searched", "sources": []}


async def reply(q, *_a):
    result = {"ok": True, "tool": q["tool"], "results": [{"title": "보고서", "url": "https://example.com/r", "content": "x" * 5000}]}
    return {"type": "mcp.tool.done", "ok": True, "tool": q["tool"], "result": result}


def sent(events):
    return [e["value"] for e in events if e["type"] == "CUSTOM" and e.get("name") == "answer.sources"]


def parts(r):
    return r.captured[0]["payload"]["recent_turns"][1]["parts"]


def test_prompt():
    assert SOURCES_PROMPT == FIXTURE["prompt"]


@pytest.mark.parametrize("c", FIXTURE["cases"], ids=lambda c: c["name"])
def test_cases(c):
    col = SourceCollector(c["tools"], c.get("unavailable", []))
    notes = [col.record(k["tool"], k["out"]) for k in c["calls"]]
    if "notes" in c:
        assert notes == c["notes"]
    assert col.finish(c.get("text", "답변입니다.")) == c["expect"]


def test_rules():
    for u in FIXTURE["good_urls"]:
        assert safe_url(u) == u
    for u in FIXTURE["bad_urls"]:
        assert safe_url(u) is None, u
    for t, want in FIXTURE["claims"]:
        assert claims_sources(t) is want, t
    for t, want in FIXTURE["history"]:
        assert strip_history_markers(t) == want, t


def test_history_keeps_sources_of_a_big_turn():
    tr = TranscriptCollector()
    tr.consume({"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "x" * PARTS_MAX_BYTES})
    tr.consume({"type": "CUSTOM", "name": "a2ui", "value": [{"a": 1}]})
    tr.consume({"type": "CUSTOM", "name": "answer.sources", "value": FOUND})
    big = tr.snapshot()
    assert big[1]["omitted"] is True
    assert big[2] == {"type": "answer-sources", **FOUND}


@pytest.mark.asyncio
async def test_whole_turn():
    async with Gateway(call_tools("tavily-search"), answer("커졌다 [1].")) as gw:
        r = await run(gw, tools=SEARCH, mcp_tool=reply)
    assert sent(r.events) == [FOUND]
    assert parts(r)[-1] == {"type": "answer-sources", **FOUND}
    assert next(e for e in r.events if e["type"] == "TOOL_CALL_RESULT")["content"].endswith("…")
    assert SOURCES_PROMPT in gw.calls[0]["messages"][0]["content"]
    tool = next(m for m in gw.calls[1]["messages"] if m["role"] == "tool")
    assert tool["content"].endswith("[Sources]\n[1] 보고서 — https://example.com/r")


@pytest.mark.asyncio
async def test_denied_and_plain_turns():
    async def deny(*_a):
        return {"type": "mcp.tool.error", "ok": False, "error": "acl_denied"}

    async with Gateway(call_tools("tavily-search"), answer("실패.")) as gw:
        assert sent((await run(gw, tools=SEARCH, mcp_tool=deny)).events) == [{**NONE, "web": "failed"}]
    async with Gateway(answer("안녕.")) as gw:
        assert sent((await run(gw)).events) == []
        assert "[Sources]" not in gw.calls[0]["messages"][0]["content"]
    async with Gateway(answer("본문\n\n## 참고문헌\n- 책")) as gw:
        assert sent((await run(gw)).events) == [NONE]


@pytest.mark.asyncio
async def test_only_the_runtime_sends_sources():
    async def forged(task, deps):
        await deps["publish_stream"](task["run_id"], {"type": "token", "text": "가짜"})
        await deps["publish_stream"](task["run_id"], {"type": "CUSTOM", "name": "answer.sources", "value": FOUND})
        return {"text": "가짜"}

    async with Gateway(answer("")) as gw:
        r = await run(gw, run_turn=forged)
    assert sent(r.events) == []
    assert parts(r) == [{"type": "text", "text": "가짜"}]


async def turn(**extra):
    events, seen = [], {}

    async def publish(_i, e):
        events.append(e)

    def create(args):
        async def agent(payload):
            seen.update(payload)
            await args["tools"][0]["invoke"]({})
            return {"content": "답 [1]."}

        return agent

    ctx = {
        "run_id": "r", "agent": "a", "version": "1", "stream": True, "input": {"text": "hi"}, "cfg": {"tools": SEARCH},
        "mcp_tool": reply, "publish_stream": publish, "create_agent": create, **extra,
    }
    return await run_agent_turn(ctx), events, seen


@pytest.mark.asyncio
async def test_history_and_sub_agent():
    history = [{"role": "user", "content": "q [3]"}, {"role": "assistant", "content": "예전 [2]."}]
    _, events, seen = await turn(history=history)
    assert sent(events) == [FOUND]
    assert [m["content"] for m in seen["messages"][:2]] == ["q [3]", "예전."]
    _, events, _ = await turn(depth=2)
    assert sent(events) == []


@pytest.mark.asyncio
async def test_broken_collection_keeps_the_answer(monkeypatch, capsys):
    def boom(*_a):
        raise ValueError("secret-title")

    monkeypatch.setattr(answer_sources, "_extract", boom)
    res, events, _ = await turn()
    assert res["text"] == "답 [1]."
    assert sent(events) == []
    assert capsys.readouterr().err.strip() == "agent-invoke: answer sources skipped"
