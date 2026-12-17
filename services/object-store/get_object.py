"""Bundle GetObject for aura-content. Fetch is injectable."""

from __future__ import annotations

import hashlib
import hmac
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote, urlsplit, urlunsplit

BUNDLE_CACHE_MAX_BYTES = 32 * 1024 * 1024
_EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
_FISSION_SECRET = "/secrets/default/aura-object-store-creds"
_FISSION_CONFIG = "/configs/default/aura-s3"


class BundleError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def sha256_prefixed(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


def _read_file(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def _env_or_fission(env: Any, key: str, fission_path: str) -> str:
    if isinstance(env, dict):
        v = env.get(key) or ""
    else:
        v = os.environ.get(key) or ""
    if v:
        return str(v)
    return _read_file(fission_path)


def assert_bundle_uri(uri: Any, tenant_id: Any) -> str:
    if not isinstance(uri, str) or not uri.startswith("s3://aura-content/"):
        raise BundleError("bundle_uri_tenant_mismatch")
    if "?" in uri or ".." in uri:
        raise BundleError("bundle_uri_tenant_mismatch")
    if not isinstance(tenant_id, str) or not tenant_id:
        raise BundleError("bundle_uri_tenant_mismatch")
    key = uri[len("s3://aura-content/") :]
    if f"/tenants/{tenant_id}/bundles/" not in "/" + key:
        raise BundleError("bundle_uri_tenant_mismatch")
    return key


def _sign(url: str, region: str, access_key: str, secret: str) -> dict[str, str]:
    parts = urlsplit(url)
    amz = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    day = amz[:8]
    canonical_headers = (
        f"host:{parts.netloc}\n"
        f"x-amz-content-sha256:{_EMPTY}\n"
        f"x-amz-date:{amz}\n"
    )
    signed = "host;x-amz-content-sha256;x-amz-date"
    canonical = "\n".join(["GET", parts.path, "", canonical_headers, signed, _EMPTY])
    scope = f"{day}/{region}/s3/aws4_request"
    string_to_sign = "\n".join(
        [
            "AWS4-HMAC-SHA256",
            amz,
            scope,
            hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        ]
    )
    key = ("AWS4" + secret).encode("utf-8")
    for part in (day, region, "s3", "aws4_request"):
        key = hmac.new(key, part.encode("utf-8"), hashlib.sha256).digest()
    signature = hmac.new(key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "x-amz-content-sha256": _EMPTY,
        "x-amz-date": amz,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
            f"SignedHeaders={signed}, Signature={signature}"
        ),
    }


def _encode_key(key: str) -> str:
    return "/".join(quote(part, safe="") for part in key.split("/"))


async def _default_fetch(url: str, headers: dict[str, str]) -> dict[str, Any]:
    import asyncio

    def run() -> dict[str, Any]:
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return {"status": resp.status, "body": resp.read()}
        except urllib.error.HTTPError as err:
            return {"status": err.code, "body": err.read()}

    return await asyncio.to_thread(run)


def assert_refs_uri(uri: Any, tenant_id: Any) -> str:
    """Chat attachment URI under the caller's tenant: s3://aura-content/tenants/{tenant}/refs/…."""
    code = "content_ref_uri_tenant_mismatch"
    if not isinstance(uri, str) or not uri.startswith("s3://aura-content/"):
        raise BundleError(code)
    if "?" in uri or ".." in uri:
        raise BundleError(code)
    if not isinstance(tenant_id, str) or not tenant_id:
        raise BundleError(code)
    key = uri[len("s3://aura-content/") :]
    if not key.startswith(f"tenants/{tenant_id}/refs/"):
        raise BundleError(code)
    return key


async def get_object(uri: str, opts: dict[str, Any] | None = None) -> bytes:
    o = opts or {}
    return await _fetch_aura_key(assert_bundle_uri(uri, o.get("tenant_id") or o.get("tenantId")), o, "bundle_missing")


async def get_ref_object(uri: str, opts: dict[str, Any] | None = None) -> bytes:
    """Chat attachment bytes — the caller's tenant only (parity with Node getRefObject)."""
    o = opts or {}
    return await _fetch_aura_key(
        assert_refs_uri(uri, o.get("tenant_id") or o.get("tenantId")), o, "content_ref_missing"
    )


async def _fetch_aura_key(key: str, o: dict[str, Any], missing: str) -> bytes:
    env = o["env"] if isinstance(o.get("env"), dict) else os.environ
    endpoint = o.get("endpoint") or _env_or_fission(
        env, "AURA_S3_ENDPOINT", f"{_FISSION_CONFIG}/AURA_S3_ENDPOINT"
    )
    region = o.get("region") or _env_or_fission(
        env, "AURA_S3_REGION", f"{_FISSION_CONFIG}/AURA_S3_REGION"
    )
    access = (
        o.get("access_key_id")
        or o.get("accessKeyId")
        or _env_or_fission(env, "ACCESS_KEY_ID", f"{_FISSION_SECRET}/ACCESS_KEY_ID")
    )
    secret = (
        o.get("secret_access_key")
        or o.get("secretAccessKey")
        or _env_or_fission(env, "ACCESS_SECRET_KEY", f"{_FISSION_SECRET}/ACCESS_SECRET_KEY")
    )
    if not endpoint or not region or not access or not secret:
        raise BundleError("object_store_unconfigured")
    fetch = o.get("fetch") or o.get("fetch_impl") or o.get("fetchImpl")
    base = str(endpoint).rstrip("/")
    path = "/aura-content/" + _encode_key(key)
    parts = urlsplit(base)
    url = urlunsplit((parts.scheme, parts.netloc, path, "", ""))
    headers = _sign(url, region, access, secret)
    try:
        if callable(fetch):
            res = await fetch(url, headers)
        else:
            res = await _default_fetch(url, headers)
    except BundleError:
        raise
    except Exception as err:
        raise BundleError(missing) from err
    status = 200
    body = b""
    if isinstance(res, dict):
        status = int(res.get("status") or 200)
        raw = res.get("body")
        body = raw if isinstance(raw, (bytes, bytearray)) else str(raw or "").encode("utf-8")
    elif isinstance(res, (bytes, bytearray)):
        body = bytes(res)
    else:
        raise BundleError(missing)
    if status >= 300:
        raise BundleError(missing)
    return bytes(body)
