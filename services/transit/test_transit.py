import json
from urllib.request import Request

import pytest

from transit import HttpTransit, MockTransit, parse_kid, tenant_kid, transit_name, user_kid

GOLDEN_ENCRYPT_URL = "http://openbao.example:8200/v1/transit/encrypt/tenant.ten.user.alice.v1"


@pytest.mark.asyncio
async def test_roundtrip_and_shred():
    kid = user_kid("ten", "alice", 1)
    assert transit_name(kid) == "tenant.ten.user.alice.v1"
    parse_kid(kid)
    parse_kid(tenant_kid("ten", 1))
    t = MockTransit()
    ct = await t.encrypt(kid, b"hello pii")
    assert ct != b"hello pii"
    assert await t.decrypt(kid, ct) == b"hello pii"
    await t.destroy_kid(kid)
    with pytest.raises(Exception):
        await t.decrypt(kid, ct)


@pytest.mark.asyncio
async def test_user_key_is_not_tenant_key():
    t = MockTransit()
    user = user_kid("ten", "alice", 1)
    ten = tenant_kid("ten", 1)
    ct = await t.encrypt(user, b"secret")
    await t.encrypt(ten, b"other")
    with pytest.raises(Exception):
        await t.decrypt(ten, ct)


@pytest.mark.asyncio
async def test_http_transit_url_matches_vault_api(monkeypatch):
    seen: list[str] = []

    class _Resp:
        status = 200

        def read(self) -> bytes:
            return json.dumps(
                {"data": {"ciphertext": "vault:v1:x", "plaintext": "b2s=", "keys": []}}
            ).encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    def fake_urlopen(req: Request, timeout=15):  # noqa: ARG001
        seen.append(req.full_url)
        return _Resp()

    monkeypatch.setattr("transit.urllib.request.urlopen", fake_urlopen)
    t = HttpTransit("http://openbao.example:8200/", "token", "transit")
    await t.encrypt(user_kid("ten", "alice", 1), b"pii")
    assert GOLDEN_ENCRYPT_URL in seen, seen


@pytest.mark.asyncio
async def test_from_env_reads_fission_secret_files(monkeypatch):
    seen: list[str] = []

    class _Resp:
        status = 200

        def read(self) -> bytes:
            return json.dumps(
                {"data": {"ciphertext": "vault:v1:x", "plaintext": "b2s=", "keys": []}}
            ).encode("utf-8")

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    def fake_urlopen(req: Request, timeout=15):  # noqa: ARG001
        seen.append(req.full_url)
        return _Resp()

    files = {
        "/secrets/default/aura-openbao/AURA_OPENBAO_ADDR": "http://openbao.example:8200/",
        "/secrets/default/aura-openbao/AURA_OPENBAO_TOKEN": "token",
    }
    monkeypatch.setattr("transit.urllib.request.urlopen", fake_urlopen)
    t = HttpTransit.from_env(env={}, read_file=lambda p: files.get(p, ""))
    assert t is not None, "Fission Secret files must configure Transit when env is empty"
    await t.encrypt(user_kid("ten", "alice", 1), b"pii")
    assert GOLDEN_ENCRYPT_URL in seen, seen
    assert HttpTransit.from_env(env={}, read_file=lambda _p: "") is None
