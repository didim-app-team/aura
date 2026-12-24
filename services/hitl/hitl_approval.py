"""Tool approval helpers shared by agent_invoke (first gate) and mcp_invoke (second check).

Contract: deploy/docs/hitl-approval.md §3 · §5. Node parity: approval.js.
Vectors shared with the Gateway signer: services/gateway/testdata/hitl-approval.cases.json.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import math
import os
import re
import secrets
import time
from datetime import datetime, timezone
from typing import Any

# ConfigMap `aura-hitl` as Fission mounts it (Function CRDs have no env field).
FISSION_CONFIG = "/configs/default/aura-hitl"
APPROVAL_TTL_S = 120
CLOCK_SKEW_S = 30


def setting(name: str, env: Any = None) -> str:
    env = os.environ if env is None else env
    if env.get(name) is not None:
        return str(env[name]).strip()
    try:
        with open(f"{FISSION_CONFIG}/{name}", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def enforce_mode(env: Any = None) -> str:
    """off | shadow | on. Unset = off; a value that is none of these is a typo in a safety switch = on."""
    v = setting("AURA_HITL_ENFORCE", env).lower()
    return "off" if v in ("", "off", "0") else "shadow" if v == "shadow" else "on"


def _es_number(f: float) -> str:
    """ECMAScript Number.prototype.toString."""
    if not math.isfinite(f):
        raise ValueError("number_not_representable")
    if f == 0:
        return "0"
    m = re.fullmatch(r"(\d)(?:\.(\d+))?e([+-]\d+)", _shortest_sci(abs(f)))
    digits, n = m[1] + (m[2] or ""), int(m[3]) + 1
    k = len(digits)
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = f"{digits[:n]}.{digits[n:]}"
    elif -6 < n <= 0:
        body = "0." + "0" * -n + digits
    else:
        e = n - 1
        body = f"{digits[0]}{'.' + digits[1:] if k > 1 else ''}e{'-' if e < 0 else '+'}{abs(e)}"
    return f"-{body}" if f < 0 else body


def _shortest_sci(f: float) -> str:
    """repr() digits (shortest round trip) as d.ddde±x."""
    mantissa, _, exp = repr(f).partition("e")
    whole, _, frac = mantissa.partition(".")
    digits = (whole + frac).lstrip("0")
    point = len(whole) if whole.strip("0") else -(len(frac) - len(frac.lstrip("0")))
    digits = digits.rstrip("0")
    e = int(exp or 0) + point - 1
    return f"{digits[0]}{'.' + digits[1:] if len(digits) > 1 else ''}e{e:+d}"


def jcs(v: Any) -> str:
    """RFC 8785 canonical JSON. ValueError = a number a reader using doubles would change."""
    if v is None or isinstance(v, (bool, str)):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, int):
        try:
            s = _es_number(float(v))
        except OverflowError as err:
            raise ValueError("number_not_representable") from err
        if s != str(v):
            raise ValueError("number_not_representable")
        return s
    if isinstance(v, float):
        return _es_number(v)
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(jcs(x) for x in v) + "]"
    if isinstance(v, dict):
        if not all(isinstance(k, str) for k in v):
            raise ValueError("key_not_string")
        keys = sorted(v, key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{jcs(v[k])}" for k in keys) + "}"
    raise ValueError("not_json")


def args_sha256(args: Any) -> str:
    return hashlib.sha256(jcs(args).encode("utf-8")).hexdigest()


def policy_for(resolved: Any, tool: str) -> dict[str, Any] | None:
    """Effective policy of one tool from a resolve response.

    None = it could not be read, which is not the same as "no policy": callers must refuse.
    """
    p = resolved.get("tool_policies") if isinstance(resolved, dict) else None
    if not isinstance(p, dict) or p.get("status") != "ok" or not isinstance(p.get("tools"), dict):
        return None
    hit = p["tools"].get(tool) or p["tools"].get("*") or p.get("default") or {"mode": "auto"}
    # An unknown mode is a denial, not a pass.
    return {**hit, "mode": hit.get("mode") if hit.get("mode") in ("auto", "required") else "deny"}


def public_keys(text: str) -> dict[str, bytes]:
    """kid → raw key, for one or more raw Ed25519 public keys (base64, comma or space separated)."""
    keys = {}
    for item in re.split(r"[\s,]+", text or ""):
        try:
            raw = base64.b64decode(item, validate=True)
        except (binascii.Error, ValueError):
            continue
        if len(raw) == 32:
            keys[hashlib.sha256(raw).hexdigest()[:16]] = raw
    return keys


def _b64url(s: str) -> bytes:
    return base64.b64decode(s + "=" * (-len(s) % 4), altchars=b"-_", validate=True)


def _signature_ok(key: bytes, signature: bytes, body: bytes) -> bool:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    try:
        Ed25519PublicKey.from_public_bytes(key).verify(signature, body)
        return True
    except InvalidSignature:
        return False


def verify_approval(
    token: Any, *, keys: dict[str, bytes], now: float, args: Any, call: dict[str, str]
) -> tuple[str | None, dict[str, Any] | None]:
    """(None, claims) when the proof covers exactly this call, else (error, None). now = epoch seconds."""
    if token is None:
        return "approval_required", None
    invalid = ("approval_invalid", None)
    try:
        body, sig = token.split(".")
        claims = json.loads(_b64url(body))
        key = keys.get(claims["kid"])
        if key is None or not _signature_ok(key, _b64url(sig), body.encode("ascii")):
            return invalid
        iat, exp = claims["iat"], claims["exp"]
        ok = (
            claims["v"] == 1
            and claims["decision"] in ("approve", "edit")
            and exp - iat <= APPROVAL_TTL_S
            and iat <= now + CLOCK_SKEW_S
            and now < exp
            and all(claims[k] == call[k] for k in ("tid", "server", "version", "tool"))
            and claims["args_sha256"] == args_sha256(args)
            and isinstance(claims["jti"], str)
            and claims["jti"] != ""
        )
        return (None, claims) if ok else invalid
    except (AttributeError, KeyError, TypeError, ValueError):
        return invalid
    except ImportError:  # the archive was built without `cryptography`: nothing can be verified
        print("hitl: cryptography missing, every approval is refused", flush=True)
        return invalid


class JtiCache:
    """One-time use, best effort: this pod only (hitl-approval.md §5)."""

    def __init__(self) -> None:
        self._used: dict[str, float] = {}

    def claim(self, jti: str, exp: float, now: float) -> bool:
        self._used = {k: e for k, e in self._used.items() if e > now}
        if jti in self._used:
            return False
        self._used[jti] = exp
        return True


def check_call(resolved: Any, req: dict[str, Any], *, keys: dict[str, bytes], jti: JtiCache, now: float) -> str | None:
    """mcp_invoke's own check before a tool runs (§5): it does not trust that the caller asked.

    Error code, None = may run.
    """
    policy = policy_for(resolved, req["tool"])
    if policy is None:
        return "approval_policy_unavailable"
    if policy["mode"] == "deny":
        return "tool_denied_by_policy"
    if policy["mode"] == "auto":
        return None
    args = req.get("arguments") if isinstance(req.get("arguments"), dict) else {}
    call = {"tid": req["principal"]["tenant_id"], "server": req["server"], "version": req["version"], "tool": req["tool"]}
    error, claims = verify_approval(req.get("approval"), keys=keys, now=now, args=args, call=call)
    if error or claims is None:
        return error or "approval_invalid"
    return None if jti.claim(claims["jti"], claims["exp"], now) else "approval_invalid"


def uuidv7() -> str:
    b = bytearray(int(time.time() * 1000).to_bytes(6, "big") + secrets.token_bytes(10))
    b[6] = (b[6] & 0x0F) | 0x70
    b[8] = (b[8] & 0x3F) | 0x80
    h = b.hex()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


def hitl_event(event_type: str, tenant_id: str, payload: dict[str, Any], event_id: str | None = None) -> dict[str, Any]:
    """Event in the common envelope (ARCHITECTURE §8). Its id makes the audit write idempotent."""
    return {
        "id": event_id or uuidv7(),
        "type": event_type,
        "tenant_id": tenant_id,
        "occurred_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "payload": payload,
        "content_ref": None,
    }
