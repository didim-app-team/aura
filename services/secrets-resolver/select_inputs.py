"""Bundle input value selection (select-inputs.js parity · bundle-inputs-user-secrets.md §4.2)."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.request
from typing import Any, Callable

_DNS = r"[a-z0-9]([-a-z0-9]*[a-z0-9])?"
_KEY = r"[-._a-zA-Z0-9]+"
_REF_RE = re.compile(rf"^k8s:secret/(?:({_DNS})/)?({_DNS})(?:#({_KEY}))?$")


class InputsError(RuntimeError):
    def __init__(self, code: str, inputs: list[str] | None = None):
        super().__init__(code)
        self.code = code
        self.status = 422
        self.inputs = inputs


def _allowed_namespaces() -> set[str]:
    raw = os.environ.get("AURA_INPUT_SECRETS_NAMESPACES", "aura-mcp-secrets")
    return {s.strip() for s in raw.split(",") if s.strip()}


def parse_secret_ref(ref: Any) -> dict[str, Any] | None:
    if not isinstance(ref, str):
        return None
    m = _REF_RE.match(ref.strip())
    if not m:
        return None
    mount = m.group(1) is None
    namespace = "default" if mount else m.group(1)
    if not mount and namespace not in _allowed_namespaces():
        return None
    return {"namespace": namespace, "name": m.group(3), "key": m.group(5), "mount": mount}


READER_TOKEN_SECRET = "aura-mcp-input-reader-token"
SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"


def default_token_dir(env: dict | None = None, exists: Callable[[str], bool] = os.path.exists) -> str:
    """AURA_INPUT_SECRETS_TOKEN_DIR → <mount root>/default/aura-mcp-input-reader-token → SA dir (§3.3)."""
    e = os.environ if env is None else env
    if e.get("AURA_INPUT_SECRETS_TOKEN_DIR"):
        return e["AURA_INPUT_SECRETS_TOKEN_DIR"]
    mounted = f"{e.get('AURA_SECRETS_MOUNT_ROOT') or '/secrets'}/default/{READER_TOKEN_SECRET}"
    return mounted if exists(f"{mounted}/token") else SA_DIR


class K8sSecretReader:
    """In-cluster Secret GET with TTL ≤ 60s."""

    def __init__(
        self,
        *,
        host: str | None = None,
        token: str | None = None,
        token_path: str | None = None,
        ca_path: str | None = None,
        ttl_s: float = 60.0,
        now: Callable[[], float] | None = None,
        request: Callable[[str, dict[str, str]], tuple[int, str]] | None = None,
    ):
        port = os.environ.get("KUBERNETES_SERVICE_PORT_HTTPS") or os.environ.get("KUBERNETES_SERVICE_PORT") or "443"
        self.host = host or os.environ.get("AURA_K8S_API") or f"https://{os.environ.get('KUBERNETES_SERVICE_HOST')}:{port}"
        self.token = token
        token_dir = None if (token_path and ca_path) else default_token_dir()
        self.token_path = token_path or f"{token_dir}/token"
        self.ca_path = ca_path or f"{token_dir}/ca.crt"
        self.ttl_s = min(ttl_s, 60.0)
        self.now = now or time.monotonic
        self.request = request or self._default_request
        self._cache: dict[str, tuple[float, dict[str, str], str | None]] = {}

    def _default_request(self, url: str, headers: dict[str, str]) -> tuple[int, str]:
        ctx = ssl.create_default_context(cafile=self.ca_path) if os.path.exists(self.ca_path) else None
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, context=ctx, timeout=5) as resp:
                return resp.status, resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            return exc.code, ""

    def _token(self) -> str:
        if self.token:
            return self.token
        try:
            with open(self.token_path, encoding="utf-8") as f:
                return f.read().strip()
        except OSError as exc:
            raise InputsError("secrets_unresolved") from exc

    async def read(self, namespace: str, name: str) -> dict[str, str]:
        key = f"{namespace}/{name}"
        hit = self._cache.get(key)
        if hit and hit[0] > self.now():
            return dict(hit[1])
        url = f"{self.host}/api/v1/namespaces/{namespace}/secrets/{name}"
        headers = {"authorization": f"Bearer {self._token()}", "accept": "application/json"}
        try:
            status, text = await asyncio.to_thread(self.request, url, headers)
        except Exception as exc:  # network
            raise InputsError("secrets_unresolved") from exc
        if status != 200:
            raise InputsError("secrets_unresolved")
        try:
            body = json.loads(text)
        except ValueError as exc:
            raise InputsError("secrets_unresolved") from exc
        data = {
            k: base64.b64decode(str(v)).decode("utf-8").strip()
            for k, v in ((body or {}).get("data") or {}).items()
        }
        labels = ((body or {}).get("metadata") or {}).get("labels") or {}
        tenant_id = labels.get("aura.secret/tenant")
        self._cache[key] = (self.now() + self.ttl_s, data, tenant_id if isinstance(tenant_id, str) else None)
        return dict(data)

    def invalidate(self, ref: str | None = None) -> None:
        if not ref:
            self._cache.clear()
            return
        p = parse_secret_ref(ref)
        if p:
            self._cache.pop(f"{p['namespace']}/{p['name']}", None)

    def invalidate_tenant(self, tenant_id: str | None) -> None:
        if not tenant_id:
            self._cache.clear()
            return
        for key, hit in list(self._cache.items()):
            if hit[2] == tenant_id:
                self._cache.pop(key, None)


_shared_reader: K8sSecretReader | None = None

_ROTATED_VALUE_KEYS = (
    "value",
    "data",
    "secrets",
    "token",
    "password",
    "api_key",
    "authorization",
    "client_secret",
)


def payload_has_secret_value(payload: Any) -> bool:
    if not isinstance(payload, dict):
        return False
    return any(payload.get(k) is not None for k in _ROTATED_VALUE_KEYS)


def _rotated_payload(event: Any) -> dict[str, Any]:
    obj = event
    if isinstance(obj, (bytes, bytearray)):
        obj = obj.decode("utf-8")
    if isinstance(obj, str):
        try:
            obj = json.loads(obj)
        except ValueError:
            return {}
    if not isinstance(obj, dict):
        return {}
    payload = obj.get("payload")
    if isinstance(payload, dict):
        return payload
    return obj


def apply_secrets_rotated(event: Any, reader: Any | None = None) -> None:
    """L0: secrets_ref/key → one; tenant_id → tenant label; else all. Values fail closed."""
    r = reader if reader is not None else _reader({})
    payload = _rotated_payload(event)
    if payload_has_secret_value(payload) or payload_has_secret_value(event if isinstance(event, dict) else None):
        r.invalidate()
        return
    if payload.get("secrets_ref"):
        r.invalidate(str(payload["secrets_ref"]))
        return
    if payload.get("key"):
        r.invalidate()
        return
    tenant_id = payload.get("tenant_id") or (event.get("tenant_id") if isinstance(event, dict) else None)
    if tenant_id:
        if hasattr(r, "invalidate_tenant"):
            r.invalidate_tenant(str(tenant_id))
        else:
            r.invalidate()
        return
    r.invalidate()


def _reader(deps: dict) -> Any:
    global _shared_reader
    if deps.get("reader") is not None:
        return deps["reader"]
    if _shared_reader is None:
        _shared_reader = K8sSecretReader()
    return _shared_reader


async def _read_ref(ref: str, deps: dict) -> Any:
    parsed = parse_secret_ref(ref)
    if parsed is None:
        raise InputsError("secrets_ref_unsupported")
    if parsed["mount"]:
        resolve_mount = deps.get("resolve_mount")
        if resolve_mount is None:
            try:
                from resolve_secrets import resolve_secrets as resolve_mount  # type: ignore
            except ImportError as exc:
                raise InputsError("secrets_unresolved") from exc
        mount_root = deps.get("mount_root") or os.environ.get("AURA_SECRETS_MOUNT_ROOT") or "/secrets"
        try:
            data = resolve_mount(f"k8s:secret/{parsed['name']}", mount_root=mount_root)
        except Exception as exc:
            raise InputsError("secrets_unresolved") from exc
    else:
        data = await _reader(deps).read(parsed["namespace"], parsed["name"])
    if not parsed["key"]:
        return data
    value = (data or {}).get(parsed["key"])
    if value in (None, ""):
        raise InputsError("secrets_unresolved")
    return value


def _present(v: Any) -> bool:
    return v is not None and v != ""


def _is_personal_ref(ref: Any) -> bool:
    parsed = parse_secret_ref(ref)
    return bool(parsed and not parsed["mount"] and str(parsed["name"]).startswith("aus-"))


async def select_inputs(
    inputs: list[dict] | None,
    cfg: dict | None = None,
    secret_refs: dict | None = None,
    deps: dict | None = None,
) -> dict[str, Any]:
    if not isinstance(inputs, list):
        raise ValueError("inputs_required_for_select")
    d = deps or {}
    out_cfg = dict(cfg or {})
    refs = secret_refs or {}
    secrets: dict[str, Any] = {}
    missing: list[str] = []

    for item in inputs:
        name = item["name"]
        if item.get("secret"):
            value = None
            ref = refs.get(name)
            if ref:
                try:
                    value = await _read_ref(ref, d)
                except InputsError as exc:
                    if exc.code == "secrets_ref_unsupported":
                        code = "secrets_ref_unsupported"
                    elif _is_personal_ref(ref):
                        code = "secrets_personal_unresolved"
                    else:
                        code = "secrets_unresolved"
                    raise InputsError(code, [name]) from exc
            if _present(value):
                secrets[name] = value
            elif item.get("required"):
                missing.append(name)
        else:
            if item.get("required") and not _present(out_cfg.get(name)):
                missing.append(name)

    if missing:
        raise InputsError("inputs_required", missing)
    return {"cfg": out_cfg, "secrets": secrets or None}
