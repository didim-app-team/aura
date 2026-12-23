"""Shared Node·Rust·Python parity cases: ../testdata/attr-policy.json."""

import json
from pathlib import Path

import pytest

import aura_otel

FIXTURE = json.loads(
    (Path(__file__).resolve().parent.parent / "testdata" / "attr-policy.json").read_text(
        encoding="utf-8"
    )
)


def expand(value):
    if isinstance(value, dict) and isinstance(value.get("$repeat"), list):
        unit, count = value["$repeat"]
        return unit * count
    if isinstance(value, dict):
        return {k: expand(v) for k, v in value.items()}
    return value


def test_constants_match_fixture():
    assert aura_otel.MASK == FIXTURE["mask"]
    assert aura_otel.MAX_CONTENT_CHARS == FIXTURE["max_content_chars"]


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: c["name"])
def test_attr_policy_fixture(case):
    attrs = expand(case["input"])
    capture = case["capture_content"]
    if case["mode"] == "sanitize":
        assert aura_otel.sanitize_attributes(attrs, capture_content=capture) == expand(
            case["expect"]
        )
    elif "error" in case:
        with pytest.raises(aura_otel.OtelAttrError) as exc:
            aura_otel.assert_safe_attributes(attrs, capture_content=capture)
        assert str(exc.value) == case["error"]
    else:
        assert aura_otel.assert_safe_attributes(attrs, capture_content=capture) == expand(
            case["expect"]
        )


def test_mask_secrets_nested():
    masked = aura_otel.mask_secrets(
        {"api_key": "sk-x", "cfg": {"token": "t", "ok": 1}, "list": [{"password": "p"}]}
    )
    assert masked == {"api_key": "***", "cfg": {"token": "***", "ok": 1}, "list": [{"password": "***"}]}
