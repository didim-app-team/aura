import os

import pytest

from resolve_secrets import (
    SecretsResolveError,
    parse_k8s_secret_ref,
    resolve_secrets,
)


def test_parse():
    assert parse_k8s_secret_ref("k8s:secret/aura-naver-search") == {
        "name": "aura-naver-search",
        "namespace": "default",
    }
    assert parse_k8s_secret_ref("secret://demo") is None


def test_passthrough_and_map():
    assert resolve_secrets("secret://demo") == "secret://demo"
    assert resolve_secrets(None) is None
    assert resolve_secrets({"client_id": "x"}) == {"client_id": "x"}


def test_mount_resolve():
    files = {
        os.path.join("/secrets", "default", "aura-naver-search", "client_id"): "id-lab",
        os.path.join(
            "/secrets", "default", "aura-naver-search", "client_secret"
        ): "sec-lab",
    }

    def readdir(_p: str) -> list[str]:
        return ["client_id", "client_secret"]

    def read_file(p: str) -> str:
        return files[p]

    assert resolve_secrets(
        "k8s:secret/aura-naver-search",
        mount_root="/secrets",
        readdir=readdir,
        read_file=read_file,
    ) == {"client_id": "id-lab", "client_secret": "sec-lab"}


def test_failures():
    with pytest.raises(SecretsResolveError) as bad:
        resolve_secrets("k8s:secret/Bad_Name!")
    assert bad.value.code == "secrets_ref_unsupported"

    def boom(_p: str) -> list[str]:
        raise FileNotFoundError("enoent")

    with pytest.raises(SecretsResolveError) as missing:
        resolve_secrets(
            "k8s:secret/aura-naver-search",
            readdir=boom,
        )
    assert missing.value.code == "secrets_unresolved"
