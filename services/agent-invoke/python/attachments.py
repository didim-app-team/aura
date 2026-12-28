"""Chat attachments (`input.attachments[]` content_ref meta) → the user message the model reads.

Parity with nodejs/attachments.js. Bytes come from the object store under the caller's tenant only
(`get_ref_object`); they never travel on NATS. Text-like files are inlined (capped), images become
image parts, anything else (PDF, read failures) is named in one line.
Contract: deploy/docs/chat-attachments.md "에이전트 읽기".
"""

from __future__ import annotations

import base64
import re
from typing import Any, Awaitable, Callable

MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
MAX_CIPHERTEXT_BYTES = 8 * 1024 * 1024
TEXT_PER_FILE_CHARS = 12000
TEXT_TOTAL_CHARS = 24000
TEXT_TYPES = {"text/plain", "text/markdown", "application/json"}
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
# PDF is accepted for upload but not extracted yet — say so, so the model does not call it broken.
PDF_NOTE = "파일은 정상 첨부됐지만 이 에이전트는 아직 PDF 본문을 읽지 못함. 필요한 부분을 텍스트로 붙여 달라고 안내할 것"


def _size_label(n: Any) -> str:
    try:
        b = int(n or 0)
    except (TypeError, ValueError):
        b = 0
    if b >= 1024 * 1024:
        return f"{b / (1024 * 1024):.1f} MB"
    if b >= 1024:
        return f"{round(b / 1024)} KB"
    return f"{b} B"


async def _decrypt_attachment(body: bytes, kid: str, transit: Any = None) -> bytes:
    if transit is None:
        try:
            from transit import transit_from_env
        except ImportError:
            from pathlib import Path
            import sys

            sys.path.append(str(Path(__file__).resolve().parents[2] / "transit"))
            from transit import transit_from_env
        transit = transit_from_env()
    if transit is None:
        err = RuntimeError("transit_unconfigured")
        err.code = "transit_unconfigured"  # type: ignore[attr-defined]
        raise err
    return await transit.decrypt(kid, body)


def attachment_uri(a: Any) -> str | None:
    if not isinstance(a, dict):
        return None
    if a.get("scheme") != "s3" or a.get("bucket") != "aura-content":
        return None
    key = a.get("key")
    if not isinstance(key, str) or not key:
        return None
    return f"s3://aura-content/{key}"


def _safe_name(a: Any, i: int) -> str:
    n = a.get("name") if isinstance(a, dict) else None
    n = re.sub(r"[\r\n\]]", " ", n).strip() if isinstance(n, str) else ""
    return n[:200] or f"attachment-{i + 1}"


async def user_content_with_attachments(
    user_text: str,
    attachments: Any,
    read_ref: Callable[[str], Awaitable[bytes]],
    transit: Any = None,
) -> str | list[dict[str, Any]]:
    """Plain string when no image, else OpenAI content parts (text first, then images)."""
    items = attachments[:MAX_ATTACHMENTS] if isinstance(attachments, list) else []
    if not items:
        return user_text
    blocks: list[str] = []
    images: list[dict[str, Any]] = []
    budget = TEXT_TOTAL_CHARS
    for i, a in enumerate(items):
        name = _safe_name(a, i)
        ctype = a.get("content_type") if isinstance(a, dict) and isinstance(a.get("content_type"), str) else ""
        uri = attachment_uri(a)
        meta = f"{ctype or 'unknown'}, {_size_label(a.get('size_bytes') if isinstance(a, dict) else 0)}"
        if uri and ctype == "application/pdf":
            blocks.append(f"[첨부: {name} ({meta}) — {PDF_NOTE}]")
            continue
        if not uri or (ctype not in TEXT_TYPES and ctype not in IMAGE_TYPES):
            blocks.append(f"[첨부: {name} ({meta}) — 이 형식은 본문을 읽을 수 없음]")
            continue
        try:
            body = await read_ref(uri)
            enc = a.get("enc") if isinstance(a, dict) else None
            encrypted = isinstance(enc, dict) and bool(enc.get("kid"))
            raw_limit = MAX_CIPHERTEXT_BYTES if encrypted else MAX_ATTACHMENT_BYTES
            if not body or len(body) > raw_limit:
                blocks.append(f"[첨부: {name} ({meta}) — 크기 초과로 읽지 않음]")
                continue
            if encrypted:
                body = await _decrypt_attachment(body, str(enc["kid"]), transit)
        except Exception as err:  # noqa: BLE001 — reported to the model, turn continues
            code = getattr(err, "code", None) or str(err) or "read_failed"
            blocks.append(f"[첨부: {name} ({meta}) — 읽기 실패: {str(code)[:80]}]")
            continue
        if not body or len(body) > MAX_ATTACHMENT_BYTES:
            blocks.append(f"[첨부: {name} ({meta}) — 크기 초과로 읽지 않음]")
            continue
        if ctype in IMAGE_TYPES:
            blocks.append(f"[첨부 이미지: {name} ({meta}) — 아래 이미지]")
            images.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{ctype};base64,{base64.b64encode(bytes(body)).decode('ascii')}"},
                }
            )
            continue
        text = bytes(body).decode("utf-8", errors="replace")
        cap = min(TEXT_PER_FILE_CHARS, budget)
        if cap <= 0:
            blocks.append(f"[첨부: {name} ({meta}) — 첨부 본문 한도를 넘어 생략]")
            continue
        cut = len(text) > cap
        if cut:
            text = text[:cap]
        budget -= len(text)
        suffix = f" — 앞 {cap}자만" if cut else ""
        blocks.append(f"[첨부: {name} ({meta}){suffix}]\n<<<\n{text}\n>>>")
    joined = "\n\n".join(x for x in [user_text, *blocks] if x)
    if not images:
        return joined
    return [{"type": "text", "text": joined}, *images]
