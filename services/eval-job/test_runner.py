"""DeepEval Job runner · Phoenix/Gateway/metrics are fakes."""

from __future__ import annotations

import json
from datetime import datetime, timezone

import runner
from runner import example_text, run_experiment, sse_text


def test_example_text_prefers_question_then_input():
    assert example_text({"question": "Q", "input": "I"}) == "Q"
    assert example_text({"input": "I"}) == "I"
    assert example_text({"text": "T"}) == "T"
    assert example_text({}) == ""


def test_sse_text_joins_deltas_and_stops_on_error():
    body = "\n".join(
        [
            'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"Hel"}',
            'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"lo"}',
            'data: {"type":"RUN_FINISHED"}',
        ]
    )
    assert sse_text(body) == ("Hello", None)
    err = 'data: {"type":"RUN_ERROR","message":"boom"}\n'
    assert sse_text(err) == ("", "boom")


class FakePhoenix:
    def __init__(self):
        self.runs = []
        self.evals = []
        self.created = None

    def examples(self, dataset_id):
        assert dataset_id == "ds1"
        return [
            {
                "id": "ex1",
                "input": {"question": "hi"},
                "output": {"answer": "hello"},
                "metadata": {},
            }
        ]

    def create_experiment(self, dataset_id, name, metadata):
        self.created = (dataset_id, name, metadata)
        return "exp1"

    def log_run(self, experiment_id, body):
        self.runs.append((experiment_id, body))
        return "run1"

    def log_evaluation(self, body):
        self.evals.append(body)


class FakeGateway:
    def __init__(self):
        self.calls = []

    def invoke(self, *, agent, version, text, session_id, token):
        self.calls.append(
            {"agent": agent, "version": version, "text": text, "session_id": session_id, "token": token}
        )
        return {"text": "hello", "error": None, "trace_id": "tr1", "run_id": "r1"}


def test_run_records_score_and_skips_missing_fields():
    phoenix = FakePhoenix()
    gateway = FakeGateway()
    seen = []

    def measure(metric, case):
        seen.append((metric, case))
        if metric == "FaithfulnessMetric" and not case.get("retrieval_context"):
            raise ValueError("retrieval_context required")
        return {"score": 0.9, "label": "pass", "explanation": "ok"}

    spec = {
        "dataset_id": "ds1",
        "agent": "demo",
        "version": "1",
        "name": "nightly",
        "tenant_id": "11111111-1111-4111-8111-111111111111",
        "metrics": ["AnswerRelevancyMetric", "FaithfulnessMetric"],
    }
    out = run_experiment(spec, phoenix=phoenix, gateway=gateway, token="tok", measure=measure)
    assert out["experiment_id"] == "exp1"
    assert phoenix.created[2]["tenant_id"] == spec["tenant_id"]
    assert gateway.calls[0]["text"] == "hi"
    assert gateway.calls[0]["token"] == "tok"
    assert gateway.calls[0]["session_id"]
    run = phoenix.runs[0][1]
    assert run["dataset_example_id"] == "ex1"
    assert run["output"] == "hello"
    assert run["trace_id"] == "tr1"
    names = {e["name"]: e for e in phoenix.evals}
    assert names["AnswerRelevancyMetric"]["result"]["score"] == 0.9
    assert names["AnswerRelevancyMetric"]["trace_id"] == "tr1"
    assert names["FaithfulnessMetric"]["error"]
    datetime.fromisoformat(run["start_time"].replace("Z", "+00:00"))
    assert json.dumps(spec)


def test_existing_experiment_id_is_reused():
    phoenix = FakePhoenix()
    spec = {
        "dataset_id": "ds1",
        "experiment_id": "exp-ready",
        "agent": "demo",
        "version": "1",
        "name": "reuse",
        "tenant_id": "t",
        "metrics": ["AnswerRelevancyMetric"],
    }
    out = run_experiment(
        spec,
        phoenix=phoenix,
        gateway=FakeGateway(),
        token="tok",
        measure=lambda *_: {"score": 1},
    )
    assert out["experiment_id"] == "exp-ready"
    assert phoenix.created is None
    assert phoenix.runs[0][0] == "exp-ready"


def test_job_token_header_is_read_from_projected_file(tmp_path, monkeypatch):
    token_file = tmp_path / "token"
    token_file.write_text("job-tok\n")
    monkeypatch.setenv("AURA_EVAL_JOB_TOKEN_FILE", str(token_file))
    from runner import job_auth_headers

    assert job_auth_headers() == {"x-aura-eval-job-token": "job-tok"}


def test_custom_geval_metric_is_accepted():
    phoenix = FakePhoenix()

    def measure(metric, case):
        assert metric["type"] == "GEval"
        assert case["input"] == "hi"
        return {"score": 1, "explanation": "custom"}

    spec = {
        "dataset_id": "ds1",
        "agent": "demo",
        "version": "1",
        "name": "custom",
        "tenant_id": "t",
        "metrics": [{"type": "GEval", "name": "Correctness", "criteria": "is correct"}],
    }
    run_experiment(spec, phoenix=phoenix, gateway=FakeGateway(), token="tok", measure=measure)
    assert phoenix.evals[0]["name"] == "Correctness"


def test_invoke_starts_the_trace_it_reports(monkeypatch):
    requests = []

    class Reply:
        def __init__(self, body):
            self.body = body

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self):
            return self.body

    def fake_urlopen(req, timeout):
        requests.append(req)
        if req.full_url.endswith("/events"):
            return Reply(b'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"ok"}\n')
        return Reply(b'{"run_id":"r1"}')

    monkeypatch.setattr(runner, "urlopen", fake_urlopen)
    gateway = runner.HttpGateway("http://gw")
    call = {"agent": "a", "version": "1", "text": "hi", "session_id": "s", "token": "tok"}
    first, second = gateway.invoke(**call), gateway.invoke(**call)

    # The Gateway continues the caller's trace, so the id sent is the id of the run's trace.
    version, trace_id, span_id, flags = requests[0].get_header("Traceparent").split("-")
    assert (version, flags) == ("00", "01")
    assert first["trace_id"] == trace_id
    assert len(trace_id) == 32 and int(trace_id, 16)
    assert len(span_id) == 16 and int(span_id, 16)
    assert first["trace_id"] != second["trace_id"]
