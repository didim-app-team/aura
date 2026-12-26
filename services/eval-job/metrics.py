"""DeepEval metrics for the eval Job. Judge calls go to the LLM Gateway."""

from __future__ import annotations

import os
from typing import Any


def _judge():
    from deepeval.models import DeepEvalBaseLLM

    class GatewayJudge(DeepEvalBaseLLM):
        def __init__(self) -> None:
            self.base = os.environ.get("AURA_LLM_GATEWAY_URL", "http://aura-llm-gateway.aura.svc.cluster.local:8080").rstrip("/")
            self.model = os.environ.get("AURA_EVAL_MODEL", "aura-auto")
            self.tenant = os.environ.get("AURA_TENANT_ID", "")

        def load_model(self):
            return self

        def get_model_name(self) -> str:
            return self.model

        def generate(self, prompt: str) -> str:
            import json
            from urllib.request import Request, urlopen

            body = json.dumps({"model": self.model, "messages": [{"role": "user", "content": prompt}]}).encode()
            req = Request(
                self.base + "/v1/chat/completions",
                data=body,
                method="POST",
                headers={"content-type": "application/json", "x-aura-tenant-id": self.tenant},
            )
            with urlopen(req, timeout=120) as resp:
                out = json.loads(resp.read().decode())
            return str((((out.get("choices") or [{}])[0].get("message") or {}).get("content")) or "")

        async def a_generate(self, prompt: str) -> str:
            return self.generate(prompt)

    return GatewayJudge()


def _case(raw: dict[str, Any]):
    from deepeval.test_case import LLMTestCase

    kwargs = {"input": raw.get("input") or "", "actual_output": raw.get("actual_output") or ""}
    if raw.get("expected_output"):
        kwargs["expected_output"] = raw["expected_output"]
    if raw.get("retrieval_context"):
        kwargs["retrieval_context"] = raw["retrieval_context"]
    if raw.get("context"):
        kwargs["context"] = raw["context"]
    return LLMTestCase(**kwargs)


def _build(metric: Any, judge: Any):
    import deepeval.metrics as metrics
    from deepeval.metrics import GEval
    from deepeval.test_case import SingleTurnParams

    if isinstance(metric, dict) or (isinstance(metric, str) and metric.startswith("{")):
        spec = metric if isinstance(metric, dict) else __import__("json").loads(metric)
        kind = spec.get("type") or "GEval"
        if kind != "GEval":
            cls = getattr(metrics, kind)
            return cls(model=judge, **{k: v for k, v in spec.items() if k not in ("type", "name")})
        params = []
        for name in spec.get("evaluation_params") or ["INPUT", "ACTUAL_OUTPUT"]:
            params.append(getattr(SingleTurnParams, name))
        return GEval(name=spec.get("name") or "custom", criteria=spec.get("criteria") or "", evaluation_params=params, model=judge)
    cls = getattr(metrics, metric)
    try:
        return cls(model=judge)
    except TypeError:
        return cls()


def measure_deepeval(metric: Any, case: dict[str, Any]) -> dict[str, Any]:
    judge = _judge()
    built = _build(metric, judge)
    built.measure(_case(case))
    score = getattr(built, "score", None)
    return {
        "score": score,
        "label": "pass" if getattr(built, "success", False) else "fail",
        "explanation": getattr(built, "reason", None),
    }
