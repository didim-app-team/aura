"""Parity with approval.selftest.js on the same vectors."""

import json
import re
from pathlib import Path

import pytest

from hitl_approval import JtiCache, args_sha256, enforce_mode, jcs, policy_for, public_keys, uuidv7, verify_approval

V = json.loads((Path(__file__).resolve().parents[1] / "gateway/testdata/hitl-approval.cases.json").read_text())


@pytest.mark.parametrize("case", V["jcs"], ids=lambda c: c["json"][:40])
def test_canonical_json(case):
    if case["canonical"] is None:
        with pytest.raises(ValueError):
            jcs(json.loads(case["json"]))
    else:
        assert jcs(json.loads(case["json"])) == case["canonical"]


def test_numbers_match_the_other_languages():
    # Same doubles, both sides of every formatting boundary.
    for f, s in [(1e20, "100000000000000000000"), (1e21, "1e+21"), (1e-6, "0.000001"), (1.5e-7, "1.5e-7"),
                 (0.1 + 0.2, "0.30000000000000004"), (-1234.5, "-1234.5"), (100.0, "100"), (2.5e25, "2.5e+25")]:
        assert jcs(f) == s
    for bad in (float("nan"), float("inf"), 10**400, {1: 2}, object()):
        with pytest.raises(ValueError):
            jcs(bad)


@pytest.mark.parametrize("case", V["verify"], ids=lambda c: c["name"])
def test_verify(case):
    error, claims = verify_approval(
        case["token"], keys=public_keys(case["public_keys"]), now=case["now"], args=case["args"], call=case["call"]
    )
    assert error == case["expect"]
    assert (claims is None) == (error is not None)


def test_hash_matches_the_signer():
    assert args_sha256(V["args"]) == V["claims"]["args_sha256"]


def test_enforce_mode():
    for value, mode in [(None, "off"), ("", "off"), ("OFF", "off"), ("0", "off"), ("Shadow", "shadow"), ("on", "on"), ("1", "on"), ("tru", "on")]:
        assert enforce_mode({} if value is None else {"AURA_HITL_ENFORCE": value}) == mode


def test_policy_for():
    def ok(tools):
        return {"tool_policies": {"status": "ok", "default": {"mode": "auto"}, "tools": tools}}

    assert policy_for(ok({}), "a")["mode"] == "auto"
    assert policy_for(ok({"*": {"mode": "required"}}), "a")["mode"] == "required"
    assert policy_for(ok({"*": {"mode": "deny"}, "a": {"mode": "auto"}}), "a")["mode"] == "auto"
    assert policy_for(ok({"a": {"mode": "odd"}}), "a")["mode"] == "deny"
    for r in (None, {}, {"tool_policies": {"status": "unavailable"}}, {"tool_policies": {"status": "ok"}}):
        assert policy_for(r, "a") is None


def test_one_time_use_and_ids():
    c = JtiCache()
    assert [c.claim("j", 10, 1), c.claim("j", 10, 2), c.claim("j", 20, 11)] == [True, False, True]
    assert re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", uuidv7())
