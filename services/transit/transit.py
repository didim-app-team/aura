"""OpenBao Transit for hot content_ref bodies (ARCHITECTURE §9.3).

L0 kid keeps colons; Transit key names cannot, so ':' is stored as '.'.
User keys are their own Transit keys — never derived from the tenant key.
"""

from __future__ import annotations

import base64
import json
import os
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Mapping

ALG = "AES-256-GCM"
_NAME = re.compile(r"^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$")
FISSION_OPENBAO_DIR = "/secrets/default/aura-openbao"


def _read_fission_file(path: str, read_file: Callable[[str], str] | None) -> str:
    if read_file is not None:
        return str(read_file(path) or "").strip()
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _env_or_fission(
    env: Mapping[str, str],
    key: str,
    read_file: Callable[[str], str] | None,
) -> str:
    raw = str(env.get(key) or "").strip()
    if raw:
        return raw
    return _read_fission_file(f"{FISSION_OPENBAO_DIR}/{key}", read_file)


class TransitError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def user_kid(tenant_id: str, user_id: str, n: int = 1) -> str:
    return f"tenant:{tenant_id}:user:{user_id}:v{n}"


def tenant_kid(tenant_id: str, n: int = 1) -> str:
    return f"tenant:{tenant_id}:v{n}"


def transit_name(kid: str) -> str:
    if not kid or "/" in kid:
        raise TransitError("kid_invalid")
    name = kid.replace(":", ".")
    if not _NAME.match(name):
        raise TransitError("kid_invalid")
    return name


def parse_kid(kid: str) -> dict[str, Any]:
    parts = str(kid or "").split(":")
    if len(parts) == 3 and parts[0] == "tenant" and parts[1] and re.fullmatch(r"v[1-9][0-9]*", parts[2]):
        return {"tenant_id": parts[1], "user_id": None, "version": int(parts[2][1:])}
    if (
        len(parts) == 5
        and parts[0] == "tenant"
        and parts[2] == "user"
        and parts[1]
        and parts[3]
        and re.fullmatch(r"v[1-9][0-9]*", parts[4])
    ):
        return {"tenant_id": parts[1], "user_id": parts[3], "version": int(parts[4][1:])}
    raise TransitError("kid_invalid")


class MockTransit:
    def __init__(self) -> None:
        self._keys: set[str] = set()
        self._destroyed: set[str] = set()

    def _key(self, kid: str) -> str:
        name = transit_name(kid)
        parse_kid(kid)
        if name in self._destroyed:
            raise TransitError("key_destroyed")
        self._keys.add(name)
        return name

    async def encrypt(self, kid: str, plaintext: bytes) -> bytes:
        name = self._key(kid)
        return f"mock:v1:{name}:".encode("utf-8") + plaintext

    async def decrypt(self, kid: str, ciphertext: bytes) -> bytes:
        name = self._key(kid)
        prefix = f"mock:v1:{name}:".encode("utf-8")
        if not ciphertext.startswith(prefix):
            raise TransitError("decrypt_failed")
        return ciphertext[len(prefix) :]

    async def destroy_kid(self, kid: str) -> None:
        name = transit_name(kid)
        self._keys.discard(name)
        self._destroyed.add(name)

    async def list_names(self) -> list[str]:
        return list(self._keys)

    def invalidate(self, _kid: str) -> None:
        return None


class HttpTransit:
    def __init__(self, addr: str, token: str, mount: str = "transit") -> None:
        self.addr = addr.rstrip("/")
        self.token = token
        self.mount = mount.strip("/")

    @classmethod
    def from_env(
        cls,
        env: Mapping[str, str] | None = None,
        read_file: Callable[[str], str] | None = None,
    ) -> "HttpTransit | None":
        source = os.environ if env is None else env
        addr = _env_or_fission(source, "AURA_OPENBAO_ADDR", read_file)
        token = _env_or_fission(source, "AURA_OPENBAO_TOKEN", read_file)
        if not addr or not token:
            return None
        mount = _env_or_fission(source, "AURA_TRANSIT_MOUNT", read_file) or "transit"
        return cls(addr, token, mount)

    def _call(self, method: str, path: str, body: dict | None = None) -> dict:
        url = f"{self.addr}/v1/{self.mount}/{path.lstrip('/')}"
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("X-Vault-Token", self.token)
        if body is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=15) as res:
                raw = res.read()
                if res.status == 204 or not raw:
                    return {}
                return json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as err:
            if err.code == 404 and method == "DELETE":
                return {}
            raise TransitError("transit_http") from err
        except Exception as err:  # noqa: BLE001
            raise TransitError("transit_http") from err

    def _ensure_key(self, name: str) -> None:
        try:
            self._call("POST", f"keys/{name}", {"type": "aes256-gcm96"})
        except TransitError:
            pass
        self._call("POST", f"keys/{name}/config", {"deletion_allowed": True})

    async def encrypt(self, kid: str, plaintext: bytes) -> bytes:
        parse_kid(kid)
        name = transit_name(kid)
        self._ensure_key(name)
        body = self._call(
            "POST",
            f"encrypt/{name}",
            {"plaintext": base64.b64encode(plaintext).decode("ascii")},
        )
        ct = ((body.get("data") or {}).get("ciphertext")) if isinstance(body, dict) else None
        if not ct:
            raise TransitError("transit_http")
        return str(ct).encode("utf-8")

    async def decrypt(self, kid: str, ciphertext: bytes) -> bytes:
        parse_kid(kid)
        name = transit_name(kid)
        body = self._call("POST", f"decrypt/{name}", {"ciphertext": ciphertext.decode("utf-8")})
        pt = ((body.get("data") or {}).get("plaintext")) if isinstance(body, dict) else None
        if not pt:
            raise TransitError("decrypt_failed")
        return base64.b64decode(pt)

    async def destroy_kid(self, kid: str) -> None:
        parse_kid(kid)
        self._call("DELETE", f"keys/{transit_name(kid)}")

    async def list_names(self) -> list[str]:
        body = self._call("GET", "keys?list=true")
        keys = ((body.get("data") or {}).get("keys")) if isinstance(body, dict) else None
        return [str(k) for k in keys] if isinstance(keys, list) else []

    def invalidate(self, _kid: str) -> None:
        return None


def transit_from_env() -> HttpTransit | None:
    return HttpTransit.from_env()
