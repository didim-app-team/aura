"""Turn transcript parts for Chat History (parity with nodejs/transcript-parts.js).

Consumes the AG-UI events this handler publishes (outside any bundle) and reduces them to
the part shapes the Chat UI renders live: text · tool-call · a2ui · hitl (the decision only). A2UI keeps the original
messages in order so the UI re-renders the same surface (chat-history-memory.md «조각»).
"""

from __future__ import annotations

import json
from typing import Any

FIELD_MAX_CHARS = 8 * 1024
PARTS_MAX_BYTES = 256 * 1024


def _as_text(v: Any) -> str:
    if isinstance(v, str):
        return v
    if v is None:
        return ""
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))


def _a2ui_messages(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        if isinstance(value.get("messages"), list):
            return value["messages"]
        if isinstance(value.get("agentToRenderer"), dict):
            return _a2ui_messages(value["agentToRenderer"])
        return [value]
    return []


class TranscriptCollector:
    def __init__(self) -> None:
        self._parts: list[dict[str, Any]] = []
        self._text_by_id: dict[str, dict[str, Any]] = {}
        self._tool_by_id: dict[str, dict[str, Any]] = {}

    def _text_part(self, message_id: str) -> dict[str, Any]:
        if message_id and message_id in self._text_by_id:
            return self._text_by_id[message_id]
        last = self._parts[-1] if self._parts else None
        if not message_id and last and last["type"] == "text" and not last.get("_id"):
            return last
        p: dict[str, Any] = {"type": "text", "text": "", "_id": message_id or None}
        self._parts.append(p)
        if message_id:
            self._text_by_id[message_id] = p
        return p

    def consume(self, event: Any) -> None:
        if not isinstance(event, dict):
            return
        t = str(event.get("type") or "")
        if t == "TEXT_MESSAGE_START":
            self._text_part(str(event.get("messageId") or "").strip())
        elif t == "TEXT_MESSAGE_CONTENT":
            p = self._text_part(str(event.get("messageId") or "").strip())
            d = event.get("delta")
            p["text"] += "" if d is None else str(d)
        elif t == "TOOL_CALL_START":
            tid = str(event.get("toolCallId") or "")
            p = {
                "type": "tool-call",
                "toolCallId": tid,
                "toolName": str(event.get("toolCallName") or "tool"),
                "argsText": "",
                "status": "complete",
            }
            self._parts.append(p)
            if tid:
                self._tool_by_id[tid] = p
        elif t == "TOOL_CALL_ARGS":
            p = self._tool_by_id.get(str(event.get("toolCallId") or ""))
            if p is not None:
                d = event.get("delta")
                p["argsText"] += str(event.get("args") or "") if d is None else str(d)
        elif t == "TOOL_CALL_RESULT":
            p = self._tool_by_id.get(str(event.get("toolCallId") or ""))
            if p is not None:
                p["result"] = event.get("content")
                if event.get("error") is not None:
                    p["status"] = "error"
        elif t == "CUSTOM" and event.get("name") == "hitl.resolved":
            v = event.get("value") if isinstance(event.get("value"), dict) else {}
            self._parts.append(
                {
                    "type": "hitl",
                    "interruptId": str(v.get("interrupt_id") or ""),
                    "toolCallId": str(v.get("toolCallId") or ""),
                    "server": str(v.get("server") or ""),
                    "toolName": str(v.get("tool") or ""),
                    "decision": str(v.get("decision") or ""),
                    "argsHash": str(v.get("args_sha256") or "")[:8],
                }
            )
        elif t == "CUSTOM" and event.get("name") == "tools.unavailable":
            servers = (event.get("value") or {}).get("servers") or []
            self._parts.append({"type": "tools-unavailable", "servers": [str(s) for s in servers]})
        elif t == "CUSTOM" and event.get("name") == "answer.truncated":
            self._parts.append({"type": "answer-truncated", "toolCall": (event.get("value") or {}).get("tool_call") is True})
        elif t == "CUSTOM" and event.get("name") == "answer.sources":
            v = event.get("value") or {}
            found = v.get("sources")
            self._parts.append(
                {"type": "answer-sources", "web": v.get("web"), "internal": v.get("internal"),
                 "sources": found if isinstance(found, list) else []}
            )
        elif t == "CUSTOM" and event.get("name") == "a2ui":
            msgs = _a2ui_messages(event.get("value"))
            if not msgs:
                return
            p = next((x for x in self._parts if x["type"] == "a2ui"), None)
            if p is None:
                p = {"type": "a2ui", "messages": []}
                self._parts.append(p)
            p["messages"].extend(msgs)

    def snapshot(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for p in self._parts:
            if p["type"] == "text":
                if p["text"]:
                    out.append({"type": "text", "text": p["text"]})
            elif p["type"] == "tool-call":
                args = p["argsText"]
                args_cut = len(args) > FIELD_MAX_CHARS
                item: dict[str, Any] = {
                    "type": "tool-call",
                    "toolCallId": p["toolCallId"],
                    "toolName": p["toolName"],
                    "argsText": args[:FIELD_MAX_CHARS],
                }
                res_cut = False
                if "result" in p:
                    raw = _as_text(p["result"])
                    if len(raw) > FIELD_MAX_CHARS:
                        item["result"] = raw[:FIELD_MAX_CHARS]
                        res_cut = True
                    else:
                        # small results keep their JSON shape (rendered like live)
                        item["result"] = p["result"]
                item["status"] = p["status"]
                if args_cut or res_cut:
                    item["truncated"] = True
                out.append(item)
            elif p["type"] == "a2ui":
                out.append({"type": "a2ui", "messages": p["messages"]})
            elif p["type"] in ("hitl", "tools-unavailable", "answer-truncated", "answer-sources"):
                out.append(dict(p))
        size = len(json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        if size <= PARTS_MAX_BYTES:
            return out
        slim: list[dict[str, Any]] = []
        for p in out:
            if p["type"] == "a2ui":
                slim.append({"type": "a2ui", "messages": [], "omitted": True})
            elif p["type"] == "tool-call":
                slim.append(
                    {
                        "type": "tool-call",
                        "toolCallId": p["toolCallId"],
                        "toolName": p["toolName"],
                        "argsText": "",
                        "status": p["status"],
                        "omitted": True,
                    }
                )
            else:
                slim.append(p)
        return slim
