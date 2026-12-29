"""Chat attachments → user content (PDF text extract parity with Node)."""

from __future__ import annotations

import io

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject

from attachments import TEXT_PER_FILE_CHARS, attachment_uri, user_content_with_attachments

T_ATT = "11111111-1111-4111-8111-111111111111"


def _att(name, ctype, body):
    return {
        "name": name,
        "scheme": "s3",
        "bucket": "aura-content",
        "key": f"tenants/{T_ATT}/refs/2026/12/{name}",
        "size_bytes": len(body),
        "content_type": ctype,
    }


def _text_pdf(text: str) -> bytes:
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=200)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    content = DecodedStreamObject()
    content.set_data(f"BT /F1 12 Tf 20 100 Td ({safe}) Tj ET".encode("latin1"))
    content_ref = writer._add_object(content)
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
    )
    page[NameObject("/Contents")] = content_ref
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _scan_pdf() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=300, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _encrypt(body: bytes, user: str, owner: str) -> bytes:
    reader = PdfReader(io.BytesIO(body))
    writer = PdfWriter()
    writer.add_page(reader.pages[0])
    writer.encrypt(user_password=user, owner_password=owner)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


@pytest.mark.asyncio
async def test_pdf_text_scan_caps_and_errors():
    store = {}
    reads = []

    async def read_ref(uri):
        reads.append(uri)
        if uri not in store:
            err = RuntimeError("content_ref_missing")
            err.code = "content_ref_missing"
            raise err
        return store[uri]

    text_pdf = _text_pdf("UNIQUE_PDF_TOKEN_AURA_42")
    pdf = _att("spec.pdf", "application/pdf", text_pdf)
    store[attachment_uri(pdf)] = text_pdf
    out = await user_content_with_attachments("요약해줘", [pdf], read_ref)
    assert attachment_uri(pdf) in reads
    assert "[첨부: spec.pdf (application/pdf," in out
    assert "<<<\nUNIQUE_PDF_TOKEN_AURA_42\n>>>" in out
    assert "텍스트로 붙여 달라" not in out

    scan_body = _scan_pdf()
    scan = _att("scan.pdf", "application/pdf", scan_body)
    store[attachment_uri(scan)] = scan_body
    scan_out = await user_content_with_attachments("읽어줘", [scan], read_ref)
    assert "텍스트를 추출할 수 없음]" in scan_out
    assert "<<<" not in scan_out

    enc_body = _encrypt(text_pdf, "secret", "owner")
    enc = _att("secret.pdf", "application/pdf", enc_body)
    store[attachment_uri(enc)] = enc_body
    enc_out = await user_content_with_attachments("읽어줘", [enc], read_ref)
    assert "암호가 걸려 본문을 읽을 수 없음]" in enc_out

    damaged = _att("broken.pdf", "application/pdf", b"%PDF-1.4\nnot a pdf")
    store[attachment_uri(damaged)] = b"%PDF-1.4\nnot a pdf"
    broken_out = await user_content_with_attachments("읽어줘", [damaged], read_ref)
    assert "PDF가 손상되어 본문을 읽을 수 없음]" in broken_out

    perm_body = _encrypt(text_pdf, "", "owner")
    perm = _att("perm.pdf", "application/pdf", perm_body)
    store[attachment_uri(perm)] = perm_body
    perm_out = await user_content_with_attachments("읽어줘", [perm], read_ref)
    assert "UNIQUE_PDF_TOKEN_AURA_42" in perm_out

    long_pdf = _text_pdf("HEAD_" + ("Z" * (TEXT_PER_FILE_CHARS + 500)))
    pdfs = [_att(f"p{i}.pdf", "application/pdf", long_pdf) for i in range(3)]
    for a in pdfs:
        store[attachment_uri(a)] = long_pdf
    capped = await user_content_with_attachments("", pdfs, read_ref)
    assert f"— 앞 {TEXT_PER_FILE_CHARS}자만]" in capped
    assert "첨부 본문 한도를 넘어 생략]" in capped
    assert "HEAD_" in capped
