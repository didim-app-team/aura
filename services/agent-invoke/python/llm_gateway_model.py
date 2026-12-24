"""LangChain BaseChatModel that only talks to Aura LLM Gateway (§9.4).

Parity with nodejs/llm-gateway-model.js. aura-auto re-sends X-Aura-Route-Pin (M5.1).
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import importlib.util
import json
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, Mapping, Sequence

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from pydantic import Field, PrivateAttr

from run_errors import LlmError, llm_error_code


def _run_coro_sync(coro: Awaitable[Any]) -> Any:
    """LangChain create_agent uses sync invoke → needs sync _generate."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    # Already inside an event loop (Fission fastapi / pytest-asyncio).
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()

AUTO_MODEL = "aura-auto"


def _load_gateway_client():
    here = Path(__file__).resolve().parent
    candidates = [here / "llm_gateway_client.py"]  # archive layout
    if len(here.parents) > 1:
        candidates.append(here.parents[1] / "llm-gateway" / "clients" / "client.py")  # monorepo
    for path in candidates:
        if path.is_file():
            spec = importlib.util.spec_from_file_location("aura_llm_gateway_client", path)
            if spec is None or spec.loader is None:
                continue
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod
    raise RuntimeError("llm_gateway_client_missing")


_client_mod = _load_gateway_client()
assert_function_llm_egress = _client_mod.assert_function_llm_egress
create_llm_gateway_client = _client_mod.create_llm_gateway_client
LlmEgressError = _client_mod.LlmEgressError


def _content_text(content: Any) -> str:
    """Message content → OpenAI string; text blocks joined as plain text (parity with Node contentText)."""
    if isinstance(content, str):
        return content
    if content is None:
        return ""
    if isinstance(content, list) and all(
        isinstance(p, str) or (isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str))
        for p in content
    ):
        return "".join(p if isinstance(p, str) else p["text"] for p in content)
    return json.dumps(content)


def _image_part(p: Any) -> dict[str, Any] | None:
    """LangChain image block → OpenAI image_url part (parity with Node imagePart)."""
    if not isinstance(p, dict):
        return None
    if p.get("type") == "image_url":
        iu = p.get("image_url")
        url = iu if isinstance(iu, str) else (iu.get("url") if isinstance(iu, dict) else None)
        return {"type": "image_url", "image_url": {"url": url}} if isinstance(url, str) and url else None
    if p.get("type") == "image":
        if isinstance(p.get("url"), str) and p["url"]:
            return {"type": "image_url", "image_url": {"url": p["url"]}}
        mime = p.get("mime_type") or p.get("mimeType")
        if isinstance(p.get("data"), str) and p["data"] and isinstance(mime, str):
            return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{p['data']}"}}
    return None


def _user_content(content: Any) -> Any:
    """Text-only → string · text + images → OpenAI parts (attachments) · else JSON form."""
    if not isinstance(content, list) or not any(_image_part(p) for p in content):
        return _content_text(content)
    parts: list[dict[str, Any]] = []
    for p in content:
        if isinstance(p, str):
            parts.append({"type": "text", "text": p})
        elif isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str):
            parts.append({"type": "text", "text": p["text"]})
        else:
            img = _image_part(p)
            if img is None:
                return json.dumps(content)
            parts.append(img)
    return parts


def _to_openai_messages(messages: Sequence[BaseMessage]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for m in messages:
        if isinstance(m, SystemMessage):
            content = _content_text(m.content)
            out.append({"role": "system", "content": content})
        elif isinstance(m, HumanMessage):
            content = _user_content(m.content)
            out.append({"role": "user", "content": content})
        elif isinstance(m, ToolMessage):
            content = _content_text(m.content)
            out.append(
                {
                    "role": "tool",
                    "content": content,
                    "tool_call_id": getattr(m, "tool_call_id", None),
                }
            )
        elif isinstance(m, AIMessage):
            content = _content_text(m.content)
            row: dict[str, Any] = {"role": "assistant", "content": content}
            tcs = getattr(m, "tool_calls", None) or []
            if tcs:
                row["tool_calls"] = [
                    {
                        "id": tc.get("id") if isinstance(tc, dict) else getattr(tc, "id", f"call_{i}"),
                        "type": "function",
                        "function": {
                            "name": tc.get("name") if isinstance(tc, dict) else getattr(tc, "name", "unknown"),
                            "arguments": json.dumps(
                                tc.get("args") if isinstance(tc, dict) else getattr(tc, "args", {}) or {}
                            ),
                        },
                    }
                    for i, tc in enumerate(tcs)
                ]
            out.append(row)
        else:
            out.append({"role": "user", "content": str(getattr(m, "content", m) or "")})
    return out


def _parse_tool_calls(raw: Any) -> list[dict[str, Any]] | None:
    """Tool calls of a reply; None when the arguments of one are not whole."""
    if not isinstance(raw, list) or not raw:
        return []
    parsed: list[dict[str, Any]] = []
    for i, tc in enumerate(raw):
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
        raw_args = fn.get("arguments") if isinstance(fn, dict) else None
        args: Any = {}
        if isinstance(raw_args, str):
            try:
                args = json.loads(raw_args or "{}")
            except json.JSONDecodeError:
                return None
        elif isinstance(raw_args, dict):
            args = raw_args
        elif isinstance(tc.get("args"), dict):
            args = tc["args"]
        parsed.append(
            {
                "id": tc.get("id") or f"call_{i}",
                "name": (fn.get("name") if isinstance(fn, dict) else None) or tc.get("name") or "unknown",
                "args": args,
                "type": "tool_call",
            }
        )
    return parsed


def _read_reply(msg: dict[str, Any], finish: Any) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    """(content, tool_calls, response_metadata) of a reply. One that ended at the output limit carries
    finish_reason "length" (run_turn tells the user). None of its tool calls is run: the provider may have
    closed the JSON of the cut one itself."""
    content = msg.get("content") if isinstance(msg.get("content"), str) else ""
    calls = _parse_tool_calls(msg.get("tool_calls"))
    if finish != "length" and calls is not None:
        return content, calls, {}
    return content, [], {"finish_reason": "length", "tool_call_dropped": bool(msg.get("tool_calls"))}


class GatewayChatModel(BaseChatModel):
    base_url: str
    tenant_id: str
    model_name: str = "aura-default"
    max_tokens: int | None = None  # the LLM Gateway has the default
    temperature: float | None = None
    bound_tools: list[Any] = Field(default_factory=list)
    _aura_gateway: bool = True
    _route_pin: str | None = PrivateAttr(default=None)
    _client: Any = PrivateAttr(default=None)
    _transport: Any = PrivateAttr(default=None)
    _trace: dict[str, Any] | None = PrivateAttr(default=None)

    def __init__(
        self,
        *,
        base_url: str,
        tenant_id: str,
        model: str = "aura-default",
        transport: Callable[[dict[str, Any]], Any] | None = None,
        route_pin: str | None = None,
        bound_tools: list[Any] | None = None,
        max_tokens: int | None = None,
        temperature: float | None = None,
        trace: dict[str, Any] | None = None,
        **kwargs: Any,
    ):
        if not base_url or not isinstance(base_url, str):
            raise LlmEgressError("base_url_required")
        assert_function_llm_egress(base_url)
        if not tenant_id or not isinstance(tenant_id, str):
            raise LlmEgressError("tenant_id_required")
        super().__init__(
            base_url=base_url,
            tenant_id=tenant_id,
            model_name=model or "aura-default",
            max_tokens=max_tokens,
            temperature=temperature,
            bound_tools=list(bound_tools or []),
            **kwargs,
        )
        self._transport = transport
        self._route_pin = str(route_pin) if route_pin else None
        self._trace = trace if isinstance(trace, dict) else None
        self._client = create_llm_gateway_client(base_url=base_url, transport=transport)
        self._aura_gateway = True

    @property
    def _llm_type(self) -> str:
        return "aura-llm-gateway"

    def get_route_pin(self) -> str | None:
        return self._route_pin

    def bind_tools(self, tools: Sequence[Any], **kwargs: Any) -> "GatewayChatModel":
        return GatewayChatModel(
            base_url=self.base_url,
            tenant_id=self.tenant_id,
            model=self.model_name,
            transport=self._transport,
            route_pin=self._route_pin,
            bound_tools=list(tools or []),
            max_tokens=self.max_tokens,
            temperature=self.temperature,
            trace=self._trace,
        )

    def _plain_messages(self, rows: list[Mapping[str, Any]]) -> list[BaseMessage]:
        converted: list[BaseMessage] = []
        for row in rows:
            role = row.get("role")
            content = row.get("content") or ""
            if role == "system":
                converted.append(SystemMessage(content=str(content)))
            elif role == "assistant":
                converted.append(AIMessage(content=str(content)))
            else:
                converted.append(HumanMessage(content=str(content)))
        return converted

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        # create_agent sync model node requires this (not async invoke).
        return _run_coro_sync(self._agenerate(messages, stop=stop, run_manager=run_manager, **kwargs))

    def _build_request(self, messages: list[BaseMessage]) -> dict[str, Any]:
        openai_msgs = _to_openai_messages(messages)
        req: dict[str, Any] = {
            "tenant_id": self.tenant_id,
            "model": self.model_name,
            "messages": openai_msgs,
        }
        if self.max_tokens is not None:
            req["max_tokens"] = self.max_tokens
        if self.temperature is not None:
            req["temperature"] = self.temperature
        for key in ("traceparent", "session_id", "run_id"):
            if self._trace and self._trace.get(key):
                req[key] = self._trace[key]
        if self._trace and self._trace.get("capture_content") is True:
            req["capture_content"] = True
        if self.bound_tools:
            try:
                from langchain_core.utils.function_calling import convert_to_openai_tool

                req["tools"] = [convert_to_openai_tool(t) for t in self.bound_tools]
            except Exception:
                req["tools"] = [
                    {
                        "type": "function",
                        "function": {
                            "name": getattr(t, "name", "tool"),
                            "description": getattr(t, "description", "") or "",
                            "parameters": {"type": "object", "properties": {}},
                        },
                    }
                    for t in self.bound_tools
                ]
        if self.model_name == AUTO_MODEL and self._route_pin:
            req["route_pin"] = self._route_pin
        return req

    async def _call(self, req: dict[str, Any], streamed: Callable[[], bool] = lambda: False) -> Any:
        import httpx

        try:
            return await self._client.chat_completions(req)
        except (httpx.HTTPError, OSError) as err:
            code = "llm_stream_interrupted" if streamed() else "llm_unavailable"
            raise LlmError(code, f"{type(err).__name__}: {err}") from err

    def _reply(self, res: Any, streamed: bool = False) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
        """Final Gateway body → _read_reply; remembers the aura-auto route tier.
        Anything that is not an answer is an error, never an empty answer."""
        body = res.get("body") if isinstance(res, dict) else None
        status = res.get("status") if isinstance(res, dict) else None
        error = body.get("error") if isinstance(body, dict) else None
        if isinstance(status, int) and not 200 <= status < 300:
            aura = body.get("aura") if isinstance(body, dict) else None
            raise LlmError(llm_error_code(status, error), {"status": status, "error": error, "aura": aura})
        if (
            self.model_name == AUTO_MODEL
            and isinstance(body, dict)
            and isinstance(body.get("aura"), dict)
            and isinstance(body["aura"].get("route"), dict)
            and body["aura"]["route"].get("tier")
        ):
            self._route_pin = str(body["aura"]["route"]["tier"])
        choice: dict[str, Any] = {}
        if isinstance(body, dict):
            choices = body.get("choices")
            if isinstance(choices, list) and choices and isinstance(choices[0], dict):
                choice = choices[0]
        msg = choice.get("message")
        if not isinstance(msg, dict):
            code = "llm_stream_interrupted" if streamed else "llm_invalid_response"
            raise LlmError(code, {"status": status, "error": error})
        return _read_reply(msg, choice.get("finish_reason"))

    async def _agenerate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        res = await self._call(self._build_request(messages))
        content, tool_calls, metadata = self._reply(res)
        ai = AIMessage(content=content, tool_calls=tool_calls, response_metadata=metadata)
        return ChatResult(generations=[ChatGeneration(message=ai)])

    async def _astream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> AsyncIterator[ChatGenerationChunk]:
        """Token streaming (LangGraph `messages` mode / astream): Gateway SSE deltas → one
        AIMessageChunk each. Tool calls and content the Gateway did not stream (cache hit ·
        tool-only reply) come from the final body. BaseChatModel fires on_llm_new_token."""
        done = object()
        queue: asyncio.Queue[Any] = asyncio.Queue()
        req = {**self._build_request(messages), "stream": True, "on_delta": queue.put_nowait}
        streamed = ""
        task = asyncio.ensure_future(self._call(req, lambda: bool(streamed)))
        task.add_done_callback(lambda _t: queue.put_nowait(done))
        try:
            while True:
                item = await queue.get()
                if item is done:
                    break
                streamed += item
                yield ChatGenerationChunk(message=AIMessageChunk(content=item))
        finally:
            if not task.done():
                task.cancel()
        content, tool_calls, metadata = self._reply(task.result(), bool(streamed))
        if not streamed and content:
            yield ChatGenerationChunk(message=AIMessageChunk(content=content))
        if tool_calls:
            yield ChatGenerationChunk(
                message=AIMessageChunk(
                    content="",
                    tool_call_chunks=[
                        {
                            "id": tc.get("id"),
                            "name": tc.get("name"),
                            "args": json.dumps(tc.get("args") or {}),
                            "index": i,
                            "type": "tool_call_chunk",
                        }
                        for i, tc in enumerate(tool_calls)
                    ],
                )
            )
        if metadata or (not streamed and not content and not tool_calls):
            yield ChatGenerationChunk(message=AIMessageChunk(content="", response_metadata=metadata))

    def invoke(self, input: Any, config: Any = None, **kwargs: Any) -> Any:  # noqa: A003
        # Sync parity with BaseChatModel — create_agent calls this.
        if isinstance(input, list) and input and isinstance(input[0], Mapping):
            result = self._generate(self._plain_messages(input))
            return {"content": result.generations[0].message.content, "raw": None}
        return super().invoke(input, config=config, **kwargs)

    async def ainvoke(self, input: Any, config: Any = None, **kwargs: Any) -> Any:  # noqa: A003
        if isinstance(input, list) and input and isinstance(input[0], Mapping):
            result = await self._agenerate(self._plain_messages(input))
            return {"content": result.generations[0].message.content, "raw": None}
        return await super().ainvoke(input, config=config, **kwargs)


def create_gateway_chat_model(
    *,
    base_url: str,
    tenant_id: str,
    model: str = "aura-default",
    transport: Callable[[dict[str, Any]], Any] | None = None,
    route_pin: str | None = None,
    max_tokens: int | None = None,
    temperature: float | None = None,
    trace: dict[str, Any] | None = None,
) -> GatewayChatModel:
    return GatewayChatModel(
        base_url=base_url,
        tenant_id=tenant_id,
        model=model,
        transport=transport,
        route_pin=route_pin,
        max_tokens=max_tokens,
        temperature=temperature,
        trace=trace,
    )
