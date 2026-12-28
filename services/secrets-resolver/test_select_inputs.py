import asyncio
import base64
import json
from pathlib import Path

import pytest

from select_inputs import (
    InputsError,
    K8sSecretReader,
    apply_secrets_rotated,
    default_token_dir,
    parse_secret_ref,
    select_inputs,
)

FIXTURE = json.loads((Path(__file__).parent / "testdata" / "select-inputs.cases.json").read_text())


class FakeReader:
    def __init__(self, store):
        self.store = store

    async def read(self, ns, name):
        hit = self.store.get(f"{ns}/{name}")
        if hit is None:
            raise InputsError("secrets_unresolved")
        return dict(hit)


def test_parse():
    assert parse_secret_ref("k8s:secret/aura-naver-search") == {
        "namespace": "default", "name": "aura-naver-search", "key": None, "mount": True,
    }
    assert parse_secret_ref("k8s:secret/aura-mcp-secrets/aus-x#value") == {
        "namespace": "aura-mcp-secrets", "name": "aus-x", "key": "value", "mount": False,
    }
    assert parse_secret_ref("k8s:secret/kube-system/x#y") is None
    assert parse_secret_ref("vault:x") is None


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_shared_cases(case):
    run = select_inputs(
        case.get("inputs") or FIXTURE["inputs"],
        case.get("cfg"),
        case.get("secret_refs"),
        {"reader": FakeReader(FIXTURE["store"])},
    )
    if "error" in case:
        with pytest.raises(InputsError) as exc:
            asyncio.run(run)
        assert exc.value.code == case["error"]["code"]
        assert exc.value.inputs == case["error"]["inputs"]
        assert exc.value.status == 422
    else:
        assert asyncio.run(run) == case["expect"]


def test_inputs_none():
    with pytest.raises(ValueError):
        asyncio.run(select_inputs(None, {}))


def test_reader_cache_and_404():
    calls = []
    now = [1000.0]

    def request(url, headers):
        calls.append(url)
        assert headers["authorization"] == "Bearer tkn"
        if url.endswith("/missing"):
            return 404, ""
        assert url == "https://k8s/api/v1/namespaces/aura-mcp-secrets/secrets/aus-a"
        return 200, json.dumps({"data": {"value": base64.b64encode(b"s3cr3t").decode()}})

    r = K8sSecretReader(host="https://k8s", token="tkn", now=lambda: now[0], request=request)
    assert asyncio.run(r.read("aura-mcp-secrets", "aus-a")) == {"value": "s3cr3t"}
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    assert len(calls) == 1
    now[0] += 61
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    assert len(calls) == 2
    with pytest.raises(InputsError):
        asyncio.run(r.read("aura-mcp-secrets", "missing"))
    r.invalidate()
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    assert len(calls) == 4


def test_secrets_rotated_invalidate_mapping():
    calls = []

    def request(url, headers):
        calls.append(url)
        name = url.rsplit("/", 1)[-1]
        tenant = "tenant-b" if name == "aus-b" else "tenant-a"
        body = {
            "metadata": {"labels": {"aura.secret/tenant": tenant}},
            "data": {"value": base64.b64encode(name.encode()).decode()},
        }
        return 200, json.dumps(body)

    r = K8sSecretReader(host="https://k8s", token="tkn", now=lambda: 1.0, request=request)
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    asyncio.run(r.read("aura-mcp-secrets", "aus-b"))
    assert len(calls) == 2
    apply_secrets_rotated(
        {"payload": {"secrets_ref": "k8s:secret/aura-mcp-secrets/aus-a#value", "tenant_id": "tenant-a"}},
        r,
    )
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    asyncio.run(r.read("aura-mcp-secrets", "aus-b"))
    assert len(calls) == 3
    apply_secrets_rotated({"payload": {"tenant_id": "tenant-b"}}, r)
    asyncio.run(r.read("aura-mcp-secrets", "aus-b"))
    assert len(calls) == 4
    apply_secrets_rotated(
        {"payload": {"value": "leak", "secrets_ref": "k8s:secret/aura-mcp-secrets/aus-a"}},
        r,
    )
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    asyncio.run(r.read("aura-mcp-secrets", "aus-b"))
    assert len(calls) == 6
    apply_secrets_rotated({"payload": {}}, r)
    asyncio.run(r.read("aura-mcp-secrets", "aus-a"))
    assert len(calls) == 7


def test_default_token_dir():
    assert default_token_dir({"AURA_INPUT_SECRETS_TOKEN_DIR": "/x"}, lambda p: False) == "/x"
    mounted = "/secrets/default/aura-mcp-input-reader-token"
    assert default_token_dir({}, lambda p: p == mounted + "/token") == mounted
    assert default_token_dir({}, lambda p: False) == "/var/run/secrets/kubernetes.io/serviceaccount"
