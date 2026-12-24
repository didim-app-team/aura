"""What a failed run says on aura.stream (it reaches the browser): a code, never the error itself.

The Chat turns codes into sentences (chat-ui lib/run-error.ts). Parity with nodejs/run-errors.js.
"""

from __future__ import annotations

import json
import re
import sys
from typing import Any

_CODE = re.compile(r"[a-z][a-z0-9_]{2,63}")


def run_error_code(err: BaseException) -> str:
    if type(err).__name__ == "GraphRecursionError":
        return "agent_step_limit"
    for v in (getattr(err, "code", None), str(err)):
        if isinstance(v, str) and _CODE.fullmatch(v):
            return v
    return "agent_failed"


class LlmError(Exception):
    """An LLM call that gave no usable answer. `detail` is for the log only."""

    def __init__(self, code: str, detail: Any = None):
        super().__init__(code)
        self.code = code
        self.detail = detail


def llm_error_code(status: int, error: Any) -> str:
    if error == "stream_interrupted":
        return "llm_stream_interrupted"
    if status == 429:
        return "llm_rate_limited"
    if status == 402:
        return "llm_budget_exceeded"
    if 400 <= status < 500 and status != 408:
        return "llm_request_rejected"
    return "llm_unavailable"


def log_run_error(run_id: str, err: BaseException) -> None:
    """Log line for the operator: the code the user saw and what really happened."""
    detail = getattr(err, "detail", None)
    extra = f" {json.dumps(detail, ensure_ascii=False, default=str)}" if detail is not None else ""
    print(f"agent-invoke: run {run_id} failed: {type(err).__name__}: {err}{extra}"[:1000], file=sys.stderr, flush=True)
