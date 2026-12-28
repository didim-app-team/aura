"""DeepEval Job: Phoenix dataset → Gateway invoke → experiment annotations.

Stdlib only for the control path. DeepEval is imported only when measuring.
"""

from __future__ import annotations

import json
import os
import sys
import uuid
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

EVAL_PRINCIPAL = "aura-eval"
JOB_TOKEN_HEADER = "x-aura-eval-job-token"
DEFAULT_JOB_TOKEN_FILE = "/var/run/secrets/aura-gateway/token"


def job_auth_headers() -> dict[str, str]:
    path = os.environ.get("AURA_EVAL_JOB_TOKEN_FILE", DEFAULT_JOB_TOKEN_FILE)
    try:
        token = open(path, encoding="utf-8").read().strip()
    except OSError:
        token = ""
    return {JOB_TOKEN_HEADER: token} if token else {}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def example_text(inp: dict[str, Any] | None) -> str:
    data = inp if isinstance(inp, dict) else {}
    for key in ("question", "input", "text", "query", "prompt"):
        val = data.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return ""


def sse_text(body: str) -> tuple[str, str | None]:
    chunks: list[str] = []
    error = None
    for raw in body.splitlines():
        line = raw[5:].strip() if raw.startswith("data:") else raw.strip()
        if not line or line == "[DONE]":
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        kind = event.get("type")
        if kind == "TEXT_MESSAGE_CONTENT" and isinstance(event.get("delta"), str):
            chunks.append(event["delta"])
        elif kind == "RUN_ERROR":
            error = str(event.get("message") or event.get("code") or "run_error")
        elif kind == "error":
            error = str(event.get("message") or event.get("code") or "run_error")
    return "".join(chunks), error


def metric_name(metric: Any) -> str:
    if isinstance(metric, str):
        return metric
    if isinstance(metric, dict):
        return str(metric.get("name") or metric.get("type") or "custom")
    return "custom"


def run_experiment(
    spec: dict[str, Any],
    *,
    phoenix: Any,
    gateway: Any,
    token: str,
    measure: Callable[[Any, dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    dataset_id = spec["dataset_id"]
    metadata = {
        "tenant_id": spec.get("tenant_id"),
        "agent": spec.get("agent"),
        "version": spec.get("version"),
        "metrics": spec.get("metrics") or [],
    }
    experiment_id = spec.get("experiment_id") or phoenix.create_experiment(
        dataset_id, spec.get("name") or "eval", metadata
    )
    for example in phoenix.examples(dataset_id):
        started = _now()
        text = example_text(example.get("input") if isinstance(example.get("input"), dict) else {})
        session_id = str(uuid.uuid4())
        invoked = gateway.invoke(
            agent=spec["agent"],
            version=spec["version"],
            text=text,
            session_id=session_id,
            token=token,
        )
        ended = _now()
        run_id = phoenix.log_run(
            experiment_id,
            {
                "dataset_example_id": example["id"],
                "output": invoked.get("text") or "",
                "repetition_number": 1,
                "start_time": started,
                "end_time": ended,
                "trace_id": invoked.get("trace_id"),
                "error": invoked.get("error"),
            },
        )
        expected = example.get("output") if isinstance(example.get("output"), dict) else {}
        case = {
            "input": text,
            "actual_output": invoked.get("text") or "",
            "expected_output": expected.get("answer") or expected.get("output") or expected.get("text"),
            "retrieval_context": (example.get("metadata") or {}).get("retrieval_context")
            or (example.get("input") or {}).get("retrieval_context"),
            "context": (example.get("metadata") or {}).get("context"),
        }
        for metric in spec.get("metrics") or []:
            eval_started = _now()
            body: dict[str, Any] = {
                "experiment_run_id": run_id,
                "name": metric_name(metric),
                "annotator_kind": "LLM",
                "start_time": eval_started,
                "end_time": _now(),
                "trace_id": invoked.get("trace_id"),
            }
            try:
                if invoked.get("error"):
                    raise RuntimeError(invoked["error"])
                result = measure(metric, case)
                body["result"] = {
                    "score": result.get("score"),
                    "label": result.get("label"),
                    "explanation": result.get("explanation"),
                }
            except Exception as err:  # missing fields and judge errors stay on the example
                body["error"] = str(err)
            phoenix.log_evaluation(body)
    return {"experiment_id": experiment_id}


class HttpPhoenix:
    def __init__(self, base: str, headers: dict[str, str]):
        self.base = base.rstrip("/")
        self.headers = headers

    def _json(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        data = None if body is None else json.dumps(body).encode()
        req = Request(self.base + path, data=data, method=method, headers={**self.headers, "content-type": "application/json"})
        with urlopen(req, timeout=60) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else {}

    def examples(self, dataset_id: str) -> list[dict[str, Any]]:
        out = self._json("GET", f"/v1/datasets/{dataset_id}/examples")
        return list((out.get("data") or {}).get("examples") or [])

    def create_experiment(self, dataset_id: str, name: str, metadata: dict[str, Any]) -> str:
        out = self._json("POST", f"/v1/datasets/{dataset_id}/experiments", {"name": name, "metadata": metadata})
        return str((out.get("data") or {}).get("id"))

    def log_run(self, experiment_id: str, body: dict[str, Any]) -> str:
        out = self._json("POST", f"/v1/experiments/{experiment_id}/runs", body)
        return str((out.get("data") or {}).get("id"))

    def log_evaluation(self, body: dict[str, Any]) -> None:
        self._json("POST", "/v1/experiment_evaluations", body)

    def list_datasets(self) -> list[dict[str, Any]]:
        out = self._json("GET", "/v1/datasets?limit=100")
        return list(out.get("data") or [])

    def list_experiments(self, dataset_id: str) -> list[dict[str, Any]]:
        out = self._json("GET", f"/v1/datasets/{dataset_id}/experiments?limit=50")
        return list(out.get("data") or [])


class HttpGateway:
    def __init__(self, base: str):
        self.base = base.rstrip("/")

    def invoke(self, *, agent: str, version: str, text: str, session_id: str, token: str) -> dict[str, Any]:
        # The Gateway continues the caller's trace, so the run's trace id is the one chosen here.
        trace_id = uuid.uuid4().hex
        headers = {
            "authorization": f"Bearer {token}",
            "content-type": "application/json",
            "traceparent": f"00-{trace_id}-{uuid.uuid4().hex[:16]}-01",
            **job_auth_headers(),
        }
        payload = json.dumps(
            {"agent": agent, "version": version, "stream": True, "session_id": session_id, "input": {"text": text}}
        ).encode()
        req = Request(self.base + "/v1/agent/invoke", data=payload, method="POST", headers=headers)
        with urlopen(req, timeout=30) as resp:
            started = json.loads(resp.read().decode())
        run_id = started.get("run_id")
        sse = Request(
            self.base + f"/v1/runs/{run_id}/events",
            method="GET",
            headers={"authorization": f"Bearer {token}", **job_auth_headers()},
        )
        with urlopen(sse, timeout=180) as resp:
            text_out, error = sse_text(resp.read().decode())
        return {"text": text_out, "error": error, "trace_id": trace_id, "run_id": run_id}


def phoenix_headers() -> dict[str, str]:
    key = (os.environ.get("PHOENIX_API_KEY") or "").strip()
    if key:
        return {"authorization": f"Bearer {key}"}
    password = (os.environ.get("PHOENIX_ADMIN_PASSWORD") or "").strip()
    if not password:
        return {}
    base = os.environ.get("PHOENIX_ENDPOINT", "http://aura-phoenix.aura.svc.cluster.local:6006").rstrip("/")
    req = Request(
        base + "/auth/login",
        data=json.dumps({"email": "admin@localhost", "password": password}).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    with urlopen(req, timeout=30) as resp:
        cookie = resp.headers.get("Set-Cookie") or ""
    token = ""
    for part in cookie.split(";"):
        if "access" in part.lower() and "=" in part:
            token = part.split("=", 1)[1].strip()
            break
    return {"cookie": cookie.split(";", 1)[0]} if not token else {"authorization": f"Bearer {token}", "cookie": cookie.split(";", 1)[0]}


def main() -> int:
    spec = json.loads(os.environ["AURA_EVAL_SPEC"])
    phoenix = HttpPhoenix(os.environ.get("PHOENIX_ENDPOINT", "http://aura-phoenix.aura.svc.cluster.local:6006"), phoenix_headers())
    gateway = HttpGateway(os.environ.get("AURA_GATEWAY_URL", "http://aura-gateway.aura.svc.cluster.local:8080"))
    from metrics import measure_deepeval

    run_experiment(spec, phoenix=phoenix, gateway=gateway, token=os.environ["AURA_EVAL_TOKEN"], measure=measure_deepeval)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (HTTPError, URLError, KeyError, json.JSONDecodeError) as err:
        print(f"eval-job failed: {err}", file=sys.stderr)
        raise SystemExit(1)
