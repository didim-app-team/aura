# `refs/` 객체 수명 — 소유·참조·보존·삭제 정책

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) **§8** · §9.3.  
DDL: [`memory_content_objects.sql`](../sql/memory_content_objects.sql) · [`control_attachments.sql`](../sql/control_attachments.sql).  
GC 알고리즘: [`object-store-orphan-gc.md`](object-store-orphan-gc.md) · 경로: [`object-store-content-ref.md`](object-store-content-ref.md).

**이 문서 범위:** 파일 하나에 대해 "누가 올렸나 · 누가 쓰고 있나 · 언제 지우나"를 어디에 기록하고 누가 지키는지.  
**Non-goals:** `archive/`·`bundles/` 수명 · 개인정보 파기([`compliance-erase.md`](compliance-erase.md)).

---

## 세 가지 기록은 서로 다르다

| 질문 | 기록 | 쓰는 쪽 | 삭제를 막나 |
|------|------|---------|-------------|
| 누가 올렸나 | `control_attachments` (업로드 시점 · 변하지 않음) | svc-control | **아니오** |
| 누가 쓰고 있나 | 사용하는 행 자체(`memory_items` · `memory_audit` · `agent_checkpoints`) 또는 `memory_content_refs` | 각 행의 소유 서비스 · `memory_content_refs`=svc-memory | **예** |
| 지우는 중/지웠나 | `memory_object_deletions` (`pending` → `deleted`) | svc-memory GC · `compliance.erase`(`reason=<request_id>`) | 새 참조를 **거부** |

`memory_content_refs`는 PG에 사용하는 행이 **없는** 참조 전용이다(아카이브 파일 · 앞으로의 채팅 재열람). 이미 행이 있는 참조를 여기에 중복 기록하지 않는다.

---

## 쓰임새별 보존

| 쓰임새 | 참조 기록 | 보존 | 상태 |
|--------|-----------|------|------|
| 일회성 채팅 첨부 | 없음 — 보낸 턴에만 읽고 History에 남지 않음 | 업로드 후 **90일** → GC | 현재 동작 |
| 채팅 재열람 | `memory_content_refs(ref_kind='chat')` — 메시지 저장과 **같은 트랜잭션** · 세션 삭제 시 제거 | 세션이 있는 동안 | 기능 없음 · 만들 때 필수 |
| 메모리 | `memory_items.metadata.content_ref` (`valid_until` 무관) | 행이 있는 동안 + 최소 90일 | 현재 동작 |
| 감사 | `memory_audit.detail.content_ref` | 12개월(TTL) | store 쓰기가 같은 TX에서 기록 |
| 체크포인트 | `agent_checkpoints.content_ref` | 행 `created_at`부터 **14일**. 행이 지워진 뒤 기존 GC(객체 90일 유예) | TTL이 행을 지우고 GC가 객체를 본다 |
| 아카이브 | `memory_content_refs(ref_kind='archive', ref_id=<archive 객체 키>)` | 아카이브 파일이 있는 동안 | 현재 동작([`memory-archive.md`](memory-archive.md)) |
| 삭제 요청(erase) | 본인 참조는 **함께 삭제** · 다른 사용자의 참조가 있으면 보존하고 보고 | 유예 없음 | [`compliance-erase.md`](compliance-erase.md) |

---

## 참조 등록과 삭제가 겹치지 않게 하는 법

DB와 S3는 한 트랜잭션으로 묶이지 않는다. 그래서 S3 삭제 **전에** DB에서 "이 키는 끝났다"를 확정한다.

1. **참조 쪽** — 위 네 테이블의 `BEFORE INSERT/UPDATE` 트리거(`memory_guard_content_ref`)가 키의 advisory lock을 **공유**로 잡고, `memory_object_deletions`에 행이 있으면 `content_ref_object_deleted`로 거부한다. 키가 그 테넌트의 경로가 아니면 `content_ref_tenant_mismatch`(GC는 소유 테넌트만 검사하므로 다른 테넌트의 참조는 보이지 않는다).
2. **GC 쪽** — 같은 키 lock을 **배타**로 잡고(대기 최대 5초) 참조를 **다시** 확인한 뒤 `pending`을 커밋한다.
3. 결과는 둘 중 하나다: GC가 새 참조를 보고 보존하거나, 참조 쪽이 거부된다.
4. **객체 교체** — 판정한 ETag·LastModified와 HEAD가 다르면 지우지 않고 `pending`을 푼다. HEAD와 삭제 사이의 교체는 `DeleteObject`의 `If-Match`(412)가 막는다(RustFS 1.0.7 확인). 내용이 **완전히 같은** 재업로드는 그 사이에 구분되지 않는다. presign 키는 매번 새 UUID라 정상 흐름에는 같은 키 재업로드가 없다.
5. **중단** — `pending`은 다음 실행이 먼저 마무리한다. 이미 지워진 객체(404)는 성공이다.

트리거가 DB에 있는 이유: `agent_checkpoints`는 다른 서비스가 쓴다. 앱 코드마다 규칙을 넣으면 하나만 빠져도 깨진다.

---

## 소유자를 모르는 파일

2026-12-22 이전 업로드는 소유자 기록이 없다. 랩의 10개(2026-12-17 · 한 테넌트)를 조사했다.

| 근거 후보 | 결과 |
|-----------|------|
| 객체 메타데이터 | 업로더 정보 없음 |
| `memory_chat_messages` | 첨부 언급 없음 · 업로드 ±3분에 대화가 있는 시각은 확인한 8건 중 4건뿐 |
| admin-ui 접속 로그 · `control_audit` | 업로드 기록 없음 |

**복원하지 않는다.** 시각이 가깝다는 것은 증거가 아니고, 틀린 소유자는 남의 파일을 지우거나 넘겨주게 만든다.

- 소유자 미상 = `refs/` 객체인데 `control_attachments`에 행이 없는 것. 추정값을 넣지 않는다.
- 보존은 다른 파일과 같다(참조가 없으면 90일 → 랩 10개는 **2027-03-17** 이후 GC 대상).
- **테넌트** 단위 erase는 접두사로 지우므로 포함된다.
- **사용자** 단위 erase는 소유자 미상 파일을 찾을 수 없다 → **개수를 결과에 보고**하고(`unowned_files`) 완료로 표시하지 않는다.

---

## erase가 지키는 것

1. 대상 = `control_attachments`의 소유 파일 + 삭제할 행이 참조하던 파일.
2. 같은 `memory_object_deletions`를 쓴다 — `pending` 등록 → S3 삭제 → `deleted`. 등록된 뒤에는 새 참조가 들어올 수 없다.
3. 다른 사용자의 행이 같은 파일을 참조하면 조용히 지우지 말고 결과에 보고한다.
4. 하루 한도·90일 유예는 적용하지 않는다. `memory_object_deletions.reason`으로 구분해 GC 한도에서 erase 몫을 뺀다.
5. 완료 기록은 이벤트만으로 충분하지 않다([작업 이력](memory-batch-cronjobs.md#작업-이력이벤트-재발행)).

---

## 검증

```bash
bash deploy/scripts/check-object-store-orphan-gc.sh   # 정적
bash deploy/scripts/smoke-memory-lifecycle.sh         # 랩: 임시 DB · 실제 Pooler · 경합/권한/DROP
```
