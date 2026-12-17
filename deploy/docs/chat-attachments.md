# Chat Attachments (`content_ref` 업로드)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §8 · Chat: [`chat-ui.md`](chat-ui.md) · Object Store: [`object-store-content-ref.md`](object-store-content-ref.md).  
구현: [`../../services/object-store/get-object.js`](../../services/object-store/get-object.js) (`presignPutRef`) · [`../../services/control/attachments.js`](../../services/control/attachments.js) · UI [`../../services/chat-ui/src/lib/attachments.ts`](../../services/chat-ui/src/lib/attachments.ts).

**이 문서 범위:** Chat **파일 첨부** → RustFS `refs/` **presign PUT** → invoke `input.attachments[]`(`content_ref` 메타) · DragOverlay.  
**Non-goals:** client AES/`enc` Transit(후속) · agent가 Object GetObject로 본문 주입 · multipart >5MiB · Admin 번들 UI 변경.

---

## 흐름

```text
Chat (paperclip | DragOverlay)
  → validate MIME/개수/크기 (client + server)
  → POST /v1/attachments/presign  { name, content_type, size_bytes }
  → PUT upload_url (SigV4 · UNSIGNED-PAYLOAD · Content-Type)
  → invoke input.attachments[] = content_ref 메타 (원문 금지)
```

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

진입점: 대화 화면 입력창과 **갤러리 히어로 입력창** 모두 paperclip을 켠다(같은 업로드·같은 `attachments` 상태). 히어로는 첨부만 있어도 보낼 수 있고, 보내면 히어로 에이전트로 새 세션을 연다.

---

## 한도 (가드)

| 항목 | 값 |
|------|-----|
| 개수 | ≤ **10** / 메시지 |
| 크기 | ≤ **5 MiB** / 파일 |
| MIME | `text/plain` · `text/markdown` · `application/json` · `application/pdf` · `image/png` · `image/jpeg` · `image/webp` |

서버 `presign`이 동일 한도를 재검증한다(클라이언트만 신뢰 금지).

---

## 경로 · `content_ref`

키: `tenants/{tenant_id}/refs/{yyyy}/{mm}/{content_id}` · URI `s3://aura-content/{key}`.

응답/`attachments[]` 항목:

```json
{
  "name": "note.pdf",
  "scheme": "s3",
  "bucket": "aura-content",
  "key": "tenants/…/refs/2026/12/…",
  "size_bytes": 12000,
  "content_type": "application/pdf"
}
```

`enc`/crypto-shred = 후속([`compliance-erase.md`](compliance-erase.md)). 본 슬라이스는 **메타만** invoke에 실고 원문 바이트는 NATS에 넣지 않는다.

---

## Chat API

| 동작 | Method · Path |
|------|---------------|
| presign | `POST /v1/attachments/presign` → `{ upload_url, headers, content_ref }` |

Gateway: `input.attachments`는 기존 `input` pass-through(별도 GW ACL 없음). Agent 본문 fetch=후속.

---

## Commands

```bash
bash deploy/scripts/check-chat-attachments.sh
node services/object-store/get-object.selftest.js
node services/control/attachments.selftest.js
bash deploy/scripts/smoke-chat-attachments.sh
```
