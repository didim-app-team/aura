# `aura.tasks.memory.object_gc` — 고아 refs GC (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §3.1–§3.2 · **§8**.  
알고리즘 정본: [`object-store-orphan-gc.md`](object-store-orphan-gc.md) (M2).  
스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
경로: [`object-store-content-ref.md`](object-store-content-ref.md).  
코드: [`services/memory/src/object_gc.rs`](../../services/memory/src/object_gc.rs) · S3 클라이언트 [`crates/aura-s3`](../../crates/aura-s3/src/lib.rs) · 매니페스트: [`../k8s/memory-object-gc/`](../k8s/memory-object-gc/).

**이 문서 범위:** List `refs/` · 90일 유예 · live 참조 스킵 · DeleteObject · 테넌트·일 한도 100 · 멱등 키.  
**Non-goals:** live provision · `archive/`/`bundles/` GC · erase · 상시 Deployment.

---

## 동작

1. 테넌트 목록 = 버킷의 `tenants/{uuid}/` prefix (`tenant_meta`에 없는 테넌트의 객체도 대상)
2. 테넌트별 `ListObjectsV2(prefix=tenants/{tenant}/refs/)` — 끝까지 페이지 순회(≤1000/페이지)
3. `LastModified < now()-90d` 후보만
4. 페이지 단위 참조 확인(한 쿼리 · 테넌트 GUC 트랜잭션) → 참조 있으면 **SKIP**. 응답의 `app.tenant_id`가 그 테넌트가 아니면 오류 — GUC가 빠지면 FORCE RLS가 모든 행을 숨겨 전부 고아로 보이기 때문
5. 아니면 **삭제 대기 등록** — 키 lock → 참조 재확인 → `memory_object_deletions` `pending` 커밋. 이때부터 새 참조는 DB가 거부한다([`content-object-lifecycle.md`](content-object-lifecycle.md))
6. HEAD로 판정한 객체와 같은지 확인 → `DeleteObject`(`If-Match` · 404=성공) → `deleted`. 바뀌었으면 보존하고 대기를 푼다(`replaced`)
7. 한도: 테넌트·**UTC 하루 100건**(`claimed_at` 집계 — 수동 실행·재시도를 합쳐서). 참조 있는 객체는 한도를 쓰지 않는다. 이전 실행이 남긴 `pending`은 한도와 무관하게 먼저 마무리한다
8. `aura.events.memory.object_gc.done` / `.error` (`NATS_URL` · JetStream ack 확인 · 발행 실패는 다음 실행이 재발행 — [작업 이력](memory-batch-cronjobs.md#작업-이력이벤트-재발행))

**실패 = 삭제 없음:** PG 조회 실패 → 그 테넌트는 아무것도 지우지 않고 다음 테넌트로. S3·DB 미설정은 503. 오류가 하나라도 있으면 `.error` · exit 1.  
**RLS·권한:** 참조 테이블 중 하나라도 정책이 알려진 테넌트 정책 하나와 **글자 그대로** 같지 않으면 `live_refs_rls_policy_unexpected`로 중단한다 — 정책이 행을 숨기면 참조가 없는 것처럼 보인다. 권한이 없으면 쿼리가 실패한다. 둘 다 삭제 0건.  
**응답:** `payload.{tenants,scanned,skipped,deleted,would_delete,replaced,capped_tenants,failed}`(개수). 지운 키는 Job 로그에 한 줄씩 남는다.  
**미리보기:** `AURA_OBJECT_GC_DRY_RUN=1` → 대상만 로그로 보고(삭제·이벤트 없음). 값은 `1/true/yes/on`·`0/false/no/off`(대소문자·앞뒤 공백 무시) — 그 밖의 값은 빈 값도 포함해 아무것도 하지 않고 exit 2.

멱등 envelope id: `object-gc:all:{yyyy-mm-dd}` (UTC).

---

## 실행 형태

| 필드 | 값 |
|------|-----|
| 실행 | **CronJob** `aura-memory-object-gc-cron` → `/aura-memory-object-gc` |
| 이미지 | `aura/memory-batch` |
| 주기 | UTC 일 1회 · `Forbid` |
| 상시 파드 | **없음** |

---

## Commands

```bash
bash deploy/scripts/check-object-store-orphan-gc.sh
cargo test -p aura-memory --lib object_gc
bash deploy/scripts/smoke-memory-lifecycle.sh   # 랩 · 임시 DB · 실제 Pooler
```
