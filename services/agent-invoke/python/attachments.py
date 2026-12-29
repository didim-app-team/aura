"""Chat attachments (`input.attachments[]` content_ref meta) → the user message the model reads.

Parity with nodejs/attachments.js. Bytes come from the object store under the caller's tenant only
(`get_ref_object`); they never travel on NATS. Text-like files and PDF text layers are inlined
(capped), images become image parts, anything else is named in one line.
Contract: deploy/docs/chat-attachments.md "에이전트 읽기".
"""

from __future__ import annotations

import base64
import io
import re
from typing import Any, Awaitable, Callable

MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
TEXT_PER_FILE_CHARS = 12000
TEXT_TOTAL_CHARS = 24000
TEXT_TYPES = {"text/plain", "text/markdown", "application/json"}
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
PDF_EMPTY = "텍스트를 추출할 수 없음"
PDF_ENCRYPTED = "암호가 걸려 본문을 읽을 수 없음"
PDF_DAMAGED = "PDF가 손상되어 본문을 읽을 수 없음"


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


def _extract_pdf_text(body: bytes) -> tuple[str | None, str | None]:
    """Return (text, None) or (None, one-line error)."""
    try:
        from pypdf import PdfReader
        from pypdf.errors import FileNotDecryptedError, PdfReadError
    except Exception:  # noqa: BLE001 — missing extractor is a damaged/unreadable file for this turn
        return None, PDF_DAMAGED
    try:
        reader = PdfReader(io.BytesIO(body))
        if reader.is_encrypted:
            try:
                unlocked = reader.decrypt("")
            except Exception:  # noqa: BLE001
                return None, PDF_ENCRYPTED
            if not unlocked:
                return None, PDF_ENCRYPTED
        parts = [(page.extract_text() or "") for page in reader.pages]
        text = "\n".join(parts).replace("\x00", "").strip()
        if not text:
            return None, PDF_EMPTY
        return text, None
    except FileNotDecryptedError:
        return None, PDF_ENCRYPTED
    except PdfReadError:
        return None, PDF_DAMAGED
    except Exception as err:  # noqa: BLE001 — turn continues with a one-line note
        msg = str(err).lower()
        if "password" in msg or "decrypt" in msg:
            return None, PDF_ENCRYPTED
        return None, PDF_DAMAGED


def _append_capped(blocks: list[str], name: str, meta: str, text: str, budget: int) -> int:
    cap = min(TEXT_PER_FILE_CHARS, budget)
    if cap <= 0:
        blocks.append(f"[첨부: {name} ({meta}) — 첨부 본문 한도를 넘어 생략]")
        return budget
    cut = len(text) > cap
    body = text[:cap] if cut else text
    suffix = f" — 앞 {cap}자만" if cut else ""
    blocks.append(f"[첨부: {name} ({meta}){suffix}]\n<<<\n{body}\n>>>")
    return budget - len(body)


async def user_content_with_attachments(
    user_text: str,
    attachments: Any,
    read_ref: Callable[[str], Awaitable[bytes]],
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
        if not uri or (ctype not in TEXT_TYPES and ctype not in IMAGE_TYPES and ctype != "application/pdf"):
            blocks.append(f"[첨부: {name} ({meta}) — 이 형식은 본문을 읽을 수 없음]")
            continue
        try:
            body = await read_ref(uri)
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
        if ctype == "application/pdf":
            text, err = _extract_pdf_text(bytes(body))
            if err:
                blocks.append(f"[첨부: {name} ({meta}) — {err}]")
                continue
            budget = _append_capped(blocks, name, meta, text or "", budget)
            continue
        text = bytes(body).decode("utf-8", errors="replace")
        budget = _append_capped(blocks, name, meta, text, budget)
    joined = "\n\n".join(x for x in [user_text, *blocks] if x)
    if not images:
        return joined
    return [{"type": "text", "text": joined}, *images]
