# `aura.tasks.memory.object_gc` — 고아 refs GC (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §3.1–§3.2 · **§8**.  
알고리즘 정본: [`object-store-orphan-gc.md`](object-store-orphan-gc.md) (M2).  
스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
경로: [`object-store-content-ref.md`](object-store-content-ref.md).  
코드: [`services/memory/src/object_gc.rs`](../../services/memory/src/object_gc.rs) · S3 클라이언트 [`crates/aura-s3`](../../crates/aura-s3/src/lib.rs) · 매니페스트: [`../k8s/memory-object-gc/`](../k8s/memory-object-gc/).

**이 문서 범위:** List `refs/` · 90일 유예 · live 참조 스킵 · DeleteObject · 배치 100 · 멱등 키.  
**Non-goals:** live provision · `archive/`/`bundles/` GC · erase · 상시 Deployment.

---

## 동작

1. 테넌트 목록 = 버킷의 `tenants/{uuid}/` prefix (`tenant_meta`에 없는 테넌트의 객체도 대상)
2. 테넌트별 `ListObjectsV2(prefix=tenants/{tenant}/refs/)` — 끝까지 페이지 순회(≤1000/페이지)
3. `LastModified < now()-90d` 후보만
4. 페이지 단위 참조 확인(한 쿼리 · 테넌트 GUC 트랜잭션) → 참조 있으면 **SKIP**. 응답의 `app.tenant_id`가 그 테넌트가 아니면 오류 — GUC가 빠지면 FORCE RLS가 모든 행을 숨겨 전부 고아로 보이기 때문
5. 아니면 `DeleteObject` (404=성공) · 테넌트당 **삭제 100건**(시도 기준)에서 멈추고 다음 날 이어감 — 참조 있는 옛 객체는 한도를 쓰지 않는다
6. `aura.events.memory.object_gc.done` / `.error` (`NATS_URL` · JetStream ack 확인 · 발행 실패는 경고)

**실패 = 삭제 없음:** PG 조회 실패 → 그 테넌트는 아무것도 지우지 않고 다음 테넌트로. S3·DB 미설정은 503. 오류가 하나라도 있으면 `.error` · exit 1.  
**응답:** `payload.{tenants,scanned,skipped,deleted,would_delete,capped_tenants,failed}`(개수). 지운 키는 Job 로그에 한 줄씩 남는다.  
**미리보기:** `AURA_OBJECT_GC_DRY_RUN=1` → 대상만 로그로 보고(삭제·이벤트 없음).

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
```
