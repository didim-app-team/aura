# Chat Attachments (`content_ref` 업로드)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §8 · §9.3 · Chat: [`chat-ui.md`](chat-ui.md) · Object Store: [`object-store-content-ref.md`](object-store-content-ref.md).  
구현: [`../../services/control/attachments.js`](../../services/control/attachments.js) · [`../../services/object-store/get-object.js`](../../services/object-store/get-object.js) (`putRefObject`/`getRefObject`) · Transit [`../../services/transit/`](../../services/transit/) · UI [`../../services/chat-ui/src/lib/attachments.ts`](../../services/chat-ui/src/lib/attachments.ts).

**이 문서 범위:** Chat **파일 첨부** → control-admin이 Transit으로 암호화한 뒤 RustFS `refs/`에 Put → invoke `input.attachments[]`(`content_ref` 메타 · `enc`) · DragOverlay.  
**Non-goals:** 브라우저 평문 PUT · 클라이언트 AES · OpenBao를 시크릿 값 SoR로 쓰기 · agent가 Object GetObject로 본문 주입 · multipart >5MiB · Admin 번들 UI 변경.

---

## 흐름

```text
Chat (paperclip | DragOverlay)
  → validate MIME/개수/크기 (client + server)
  → POST /v1/attachments  { name, content_type, size_bytes, content_base64 }
  → control-admin이 사용자 kid로 Transit 암호화 후 refs/ Put · content_ref.enc 기록
  → invoke input.attachments[] = content_ref 메타 (원문 금지)
```

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

`POST /v1/attachments/presign`은 `410 plaintext_upload_forbidden`이다. 브라우저는 S3에 직접 PUT하지 않는다. 클라이언트 AES는 브라우저에 키가 가므로 쓰지 않는다.

업로드 JSON은 admin-ui nginx `location /v1/`을 지난다. 5 MiB 평문의 `content_base64`는 약 6.7 MiB라서 이 location의 `client_max_body_size`는 **8m**이다. nginx 기본 1m이면 약 750 KiB를 넘는 파일이 `413`이 된다.

진입점: 대화 화면 입력창과 **갤러리 히어로 입력창** 모두 paperclip을 켠다(같은 업로드·같은 `attachments` 상태). 히어로는 첨부만 있어도 보낼 수 있고, 보내면 히어로 에이전트로 새 세션을 연다.

보내기 전: 입력창 바로 위 트레이(`AttachmentTray`)에 `업로드된 파일 n/10` 알약(⋮ → 모두 삭제)과 파일 카드(이름·확장자 · × 개별 삭제)를 보여 준다. 업로드 중·거부 안내만 텍스트로 남긴다.

보낸 턴: 업로드가 끝난 첨부(이름·MIME·크기)를 사용자 메시지에 붙여 말풍선 위에 파일 카드로 보여 준다. 첨부만 보낸 턴은 카드만 그린다. 첨부 표시는 현재 세션 화면 상태뿐이며 Chat History로 다시 연 대화에는 남지 않는다(transcript=텍스트).

---

## 한도 (가드)

| 항목 | 값 |
|------|-----|
| 개수 | ≤ **10** / 메시지 |
| 크기 | ≤ **5 MiB** / 파일 (평문) |
| MIME | `text/plain` · `text/markdown` · `application/json` · `application/pdf` · `image/png` · `image/jpeg` · `image/webp` |

이미지는 base64로 커져 LLM Gateway에 간다. 한 메시지의 최대치(10 × 5 MiB)까지 받도록 상한을 정했다 — [`services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md) «요청 크기». 개수나 크기를 늘리면 그쪽도 함께 바꾼다.

서버 `POST /v1/attachments`가 동일 한도를 재검증한다(클라이언트만 신뢰 금지). 객체에 올라가는 바이트는 암호문이라 `content_ref.size_bytes`는 암호문 길이다.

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
  "size_bytes": 12048,
  "content_type": "application/pdf",
  "enc": {
    "alg": "AES-256-GCM",
    "kid": "tenant:{tenant_id}:user:{user_id}:v1"
  }
}
```

첨부는 업로더가 있으므로 kid는 `tenant:{tenant_id}:user:{user_id}:v{N}`이다. N은 1부터. 사용자 키는 Transit에 따로 두고 테넌트 키에서 유도하지 않는다.

### 소유자 기록 (`control_attachments`)

업로드는 Put **전에** `(tenant_id, object_key, principal_id)`를 [`control_attachments`](../sql/control_attachments.sql)에 남긴다(FORCE RLS). 기록에 실패하면 객체도 올리지 않는다 — 소유자를 모르는 객체는 삭제 요청 때 찾을 수 없다. 파일 이름은 저장하지 않는다. principal이 없으면 `400 principal_id_required`.  
업로드 **기록**이지 객체 존재 증명이 아니다(업로드 실패·GC 삭제 후에도 남음). 2026-12-22 이전 업로드는 기록이 없다(복원하지 않음 — [소유자 미상 정책](content-object-lifecycle.md#소유자를-모르는-파일)). DDL은 control-admin 이미지보다 **먼저** 적용한다(`apply-control-ddl.sh` — `apply-admin-ui.sh`·`apply-ghcr-pin.sh`가 이미지 전에 호출).  
참조 없는 첨부는 업로드 90일 뒤 object GC가 지운다([`object-store-orphan-gc.md`](object-store-orphan-gc.md)).

Transit env가 없으면 `501 transit_unconfigured`. live OpenBao 설치는 ROADMAP `@eric`/M5다. 키 파기는 [`compliance-erase.md`](compliance-erase.md).

---

## Chat API

| 동작 | Method · Path |
|------|---------------|
| 업로드 | `POST /v1/attachments` → `{ content_ref, content_uri }` (`content_ref.enc` 필수) |
| 옛 presign | `POST /v1/attachments/presign` → `410 plaintext_upload_forbidden` |

Admin 번들 업로드(`/v1/bundles/presign`)는 브라우저 `/s3/` PUT을 그대로 쓴다. Chat 첨부는 그 경로를 쓰지 않는다.

Gateway: `input.attachments`는 기존 `input` pass-through(별도 GW ACL 없음).

---

## 에이전트 읽기 (agent-invoke · Node `attachments.js` = Python `attachments.py`)

agent-invoke가 `input.attachments[]`를 읽어 **이번 턴 사용자 메시지**에 붙인다. 바이트는 object store에서 직접 읽고 NATS에는 싣지 않는다. `enc.kid`가 있으면 Transit으로 복호한다. 키가 파기됐으면 그 파일만 읽기 실패로 적고 턴은 진행한다.

| 규칙 | 내용 |
|------|------|
| 읽기 범위 | `getRefObject` / `get_ref_object` — 키가 `tenants/{principal.tenant_id}/refs/`로 **시작**해야 함(다른 테넌트·`bundles/`·`..`·다른 버킷은 fetch 전에 `content_ref_uri_tenant_mismatch`) |
| 암호문 | `enc`가 있으면 읽기 상한 **8 MiB**, 복호 뒤 평문 상한 **5 MiB** |
| 텍스트 (`text/plain`·`text/markdown`·`application/json`) | `[첨부: 이름 (형식, 크기)]` + `<<<`본문`>>>`로 질문 뒤에 붙임 · 파일당 **12,000자** · 턴 합계 **24,000자**(넘으면 자르거나 생략하고 그렇게 적음) |
| 이미지 (`png`·`jpeg`·`webp`) | OpenAI `image_url` data URL 파트로 전달(텍스트 파트 다음) · Gateway는 배열 content를 그대로 provider에 넘김 |
| PDF | 본문을 읽지 않고 "정상 첨부됐지만 아직 PDF 본문을 읽지 못함 · 텍스트로 붙여 달라고 안내" 한 줄(추출 라이브러리는 allowlist 밖 · 후속). 이유를 적지 않으면 모델이 "파일이 손상됐다"고 지어냄(랩 실측) |
| 그 밖 | `[첨부: 이름 (형식, 크기) — 이 형식은 본문을 읽을 수 없음]` 한 줄 |
| 실패 | 읽기·복호 실패·크기 초과는 해당 파일에 한 줄로 적고 턴은 진행 |
| 이름 | 줄바꿈·`]` 제거, 200자 · 최대 10개 |

같은 테넌트 안에서는 `content_id`(무작위)를 아는 사람만 그 첨부를 가리킬 수 있다. principal 단위 소유 검증은 후속(기록은 `control_attachments`에 있음).
히스토리: 첨부 본문은 이번 턴에만 들어간다(이후 턴의 history·메모리 캡처에는 질문 텍스트만).

agent-invoke Node·Python Function은 Secret `aura-openbao`를 `/secrets/default/aura-openbao/`에 마운트하고, Transit 클라이언트는 env가 없으면 그 파일을 읽는다. `ensure-openbao-function-secret.sh`가 Function 적용 전에 Secret을 둔다. sandbox egress는 `aura-openbao.aura:8200`을 연다. live OpenBao 설치는 ROADMAP `@eric`/M5다. 값이 비어 있으면 암호화 첨부 복호는 `transit_unconfigured`로 실패한다.

---

## Commands

```bash
bash deploy/scripts/check-chat-attachments.sh
node services/object-store/get-object.selftest.js
node services/control/attachments.selftest.js
node services/transit/transit.selftest.js
bash deploy/scripts/smoke-chat-attachments.sh
```
