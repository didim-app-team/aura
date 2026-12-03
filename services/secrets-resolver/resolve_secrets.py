"""k8s:secret/<name> → Fission mount map (Node resolve-secrets.js parity)."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Callable

_K8S_SECRET_RE = re.compile(r"^k8s:secret/([a-z0-9]([-a-z0-9]*[a-z0-9])?)$", re.I)


class SecretsResolveError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code
        self.status = 422


def parse_k8s_secret_ref(ref: Any) -> dict[str, str] | None:
    if not isinstance(ref, str) or not ref:
        return None
    m = _K8S_SECRET_RE.match(ref.strip())
    if not m:
        return None
    return {"name": m.group(1), "namespace": "default"}


def resolve_secrets(
    ref: Any,
    *,
    mount_root: str = "/secrets",
    namespace: str | None = None,
    readdir: Callable[[str], list[str]] | None = None,
    read_file: Callable[[str], str] | None = None,
) -> Any:
    if ref is None or ref == "":
        return None
    if isinstance(ref, dict):
        return dict(ref)
    if not isinstance(ref, str):
        raise SecretsResolveError("secrets_ref_unsupported")
    trimmed = ref.strip()
    if trimmed.startswith("k8s:") and parse_k8s_secret_ref(trimmed) is None:
        raise SecretsResolveError("secrets_ref_unsupported")
    parsed = parse_k8s_secret_ref(trimmed)
    if parsed is None:
        return trimmed

    ns = namespace or parsed["namespace"]
    directory = os.path.join(mount_root, ns, parsed["name"])
    list_dir = readdir or (lambda p: os.listdir(p))
    read = read_file or (lambda p: Path(p).read_text(encoding="utf-8"))

    try:
        names = list_dir(directory)
    except OSError as exc:
        raise SecretsResolveError("secrets_unresolved") from exc
    if not names:
        raise SecretsResolveError("secrets_unresolved")

    out: dict[str, str] = {}
    for name in names:
        if not name or name.startswith("."):
            continue
        try:
            out[name] = read(os.path.join(directory, name)).strip()
        except OSError as exc:
            raise SecretsResolveError("secrets_unresolved") from exc
    if not out:
        raise SecretsResolveError("secrets_unresolved")
    return out
