# Chat Attachments (`content_ref` 업로드)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §8 · Chat: [`chat-ui.md`](chat-ui.md) · Object Store: [`object-store-content-ref.md`](object-store-content-ref.md).  
구현: [`../../services/object-store/get-object.js`](../../services/object-store/get-object.js) (`presignPutRef`) · [`../../services/control/attachments.js`](../../services/control/attachments.js) · UI [`../../services/chat-ui/src/lib/attachments.ts`](../../services/chat-ui/src/lib/attachments.ts).

**이 문서 범위:** Chat **파일 첨부** → RustFS `refs/` **presign PUT** → invoke `input.attachments[]`(`content_ref` 메타) · DragOverlay.  
**Non-goals:** 앱 계층 암호화(저장 암호화는 §9.3 인프라 계층) · agent가 Object GetObject로 본문 주입 · multipart >5MiB · Admin 번들 UI 변경.

---

## 흐름

```text
Chat (paperclip | DragOverlay)
  → validate MIME/개수/크기 (client + server)
  → POST /v1/attachments/presign  { name, content_type, size_bytes }
  → PUT upload_path (브라우저 · 같은 origin nginx `/s3/`) | upload_url (클러스터 내부) (SigV4 · UNSIGNED-PAYLOAD · Content-Type)
  → invoke input.attachments[] = content_ref 메타 (원문 금지)
```

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

진입점: 대화 화면 입력창과 **갤러리 히어로 입력창** 모두 paperclip을 켠다(같은 업로드·같은 `attachments` 상태). 히어로는 첨부만 있어도 보낼 수 있고, 보내면 히어로 에이전트로 새 세션을 연다.

보내기 전: 입력창 바로 위 트레이(`AttachmentTray`)에 `업로드된 파일 n/10` 알약(⋮ → 모두 삭제)과 파일 카드(이름·확장자 · × 개별 삭제)를 보여 준다. 업로드 중·거부 안내만 텍스트로 남긴다.

보낸 턴: 업로드가 끝난 첨부(이름·MIME·크기)를 사용자 메시지에 붙여 말풍선 위에 파일 카드로 보여 준다. 첨부만 보낸 턴은 카드만 그린다. 첨부 표시는 현재 세션 화면 상태뿐이며 Chat History로 다시 연 대화에는 남지 않는다(transcript=텍스트).

---

## 한도 (가드)

| 항목 | 값 |
|------|-----|
| 개수 | ≤ **10** / 메시지 |
| 크기 | ≤ **5 MiB** / 파일 |
| MIME | `text/plain` · `text/markdown` · `application/json` · `application/pdf` · `image/png` · `image/jpeg` · `image/webp` |

이미지는 base64로 커져 LLM Gateway에 간다. 한 메시지의 최대치(10 × 5 MiB)까지 받도록 상한을 정했다 — [`services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md) «요청 크기». 개수나 크기를 늘리면 그쪽도 함께 바꾼다.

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

### 소유자 기록 (`control_attachments`)

presign은 업로드 URL을 주기 **전에** `(tenant_id, object_key, principal_id)`를 [`control_attachments`](../sql/control_attachments.sql)에 남긴다(FORCE RLS). 기록에 실패하면 URL도 주지 않는다 — 소유자를 모르는 객체는 삭제 요청 때 찾을 수 없다. 파일 이름은 저장하지 않는다. principal이 없으면 `400 principal_id_required`.  
업로드 **기록**이지 객체 존재 증명이 아니다(업로드 안 함·GC 삭제 후에도 남음). 2026-12-22 이전 업로드는 기록이 없다(복원하지 않음 — [소유자 미상 정책](content-object-lifecycle.md#소유자를-모르는-파일)). DDL은 control-admin 이미지보다 **먼저** 적용한다(`apply-control-ddl.sh` — `apply-admin-ui.sh`·`apply-ghcr-pin.sh`가 이미지 전에 호출).  
참조 없는 첨부는 업로드 90일 뒤 object GC가 지운다([`object-store-orphan-gc.md`](object-store-orphan-gc.md)).

파기는 객체를 직접 지운다([`compliance-erase.md`](compliance-erase.md)). 본 슬라이스는 **메타만** invoke에 실고 원문 바이트는 NATS에 넣지 않는다.

---

## Chat API

| 동작 | Method · Path |
|------|---------------|
| presign | `POST /v1/attachments/presign` → `{ upload_url, upload_path?, headers, content_ref }` |

### 브라우저 업로드 경로 (`upload_path`)

`upload_url`의 S3 호스트(`rustfs.aura.svc.cluster.local:9000`)는 클러스터 안에서만 풀린다. 브라우저에서 그대로 PUT하면 실패한다(`upload_failed`).
control-admin에 `AURA_S3_BROWSER_PATH_PREFIX=/s3`가 있으면 응답에 `upload_path=/s3/aura-content/<key>`를 더하고, UI는 이 경로를 우선한다.
admin-ui nginx `location /s3/aura-content/`가 RustFS로 넘긴다.

| 규칙 | 내용 |
|------|------|
| 메서드 | **PUT만**(`limit_except PUT { deny all; }`) — UI origin으로 GET·목록 불가 |
| Host | 서명한 내부 호스트(`rustfs.aura.svc.cluster.local:9000`)로 고정 — SigV4가 `host`를 서명 |
| 인증 | presign 서명 그대로(키·만료·Content-Type 변조 시 403) · nginx는 자격 증명을 갖지 않음 |
| 크기 | `client_max_body_size 64m`(번들 포함) · 첨부 5 MiB 한도는 presign·클라이언트가 강제 |

같은 경로를 Admin 번들 업로드(`/v1/bundles/presign`)도 쓴다. 스크립트·클러스터 내부 호출은 `upload_url`을 그대로 쓴다.

Gateway: `input.attachments`는 기존 `input` pass-through(별도 GW ACL 없음).

---

## 에이전트 읽기 (agent-invoke · Node `attachments.js` = Python `attachments.py`)

agent-invoke가 `input.attachments[]`를 읽어 **이번 턴 사용자 메시지**에 붙인다. 바이트는 object store에서 직접 읽고 NATS에는 싣지 않는다.

| 규칙 | 내용 |
|------|------|
| 읽기 범위 | `getRefObject` / `get_ref_object` — 키가 `tenants/{principal.tenant_id}/refs/`로 **시작**해야 함(다른 테넌트·`bundles/`·`..`·다른 버킷은 fetch 전에 `content_ref_uri_tenant_mismatch`) |
| 텍스트 (`text/plain`·`text/markdown`·`application/json`) | `[첨부: 이름 (형식, 크기)]` + `<<<`본문`>>>`로 질문 뒤에 붙임 · 파일당 **12,000자** · 턴 합계 **24,000자**(넘으면 자르거나 생략하고 그렇게 적음) |
| 이미지 (`png`·`jpeg`·`webp`) | OpenAI `image_url` data URL 파트로 전달(텍스트 파트 다음) · Gateway는 배열 content를 그대로 provider에 넘김 |
| PDF (`application/pdf`) | 텍스트 레이어를 추출해 텍스트 첨부와 같은 형식·한도로 붙임. 추출은 Node `pdfjs-dist`(텍스트만, canvas 없음) · Python `pypdf`. 스캔본·빈 추출은 `[첨부: … — 텍스트를 추출할 수 없음]`. 사용자 암호 PDF는 `암호가 걸려 본문을 읽을 수 없음`. 소유자 암호만 있고 사용자 암호가 빈 파일은 본문을 읽음. 손상은 `PDF가 손상되어 본문을 읽을 수 없음`. OCR 없음 |
| 그 밖 | `[첨부: 이름 (형식, 크기) — 이 형식은 본문을 읽을 수 없음]` 한 줄 |
| 실패 | 읽기 실패·5 MiB 초과는 해당 파일에 한 줄로 적고 턴은 진행 |
| 이름 | 줄바꿈·`]` 제거, 200자 · 최대 10개 |

같은 테넌트 안에서는 `content_id`(무작위)를 아는 사람만 그 첨부를 가리킬 수 있다. principal 단위 소유 검증은 후속(기록은 `control_attachments`에 있음).
히스토리: 첨부 본문은 이번 턴에만 들어간다(이후 턴의 history·메모리 캡처에는 질문 텍스트만).

---

## Commands

```bash
bash deploy/scripts/check-chat-attachments.sh
node services/object-store/get-object.selftest.js
node services/control/attachments.selftest.js
node services/agent-invoke/nodejs/attachments.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_attachments.py -q)
bash deploy/scripts/smoke-chat-attachments.sh
```
