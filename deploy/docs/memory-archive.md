# `aura.tasks.memory.archive` — 콜드 episodic Parquet (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #8 · §3.2 · **§6.2.2** · **§8**.  
수치: [`memory-ttl-policy.md`](memory-ttl-policy.md) (episodic 핫 **24개월**).  
TTL 조율: [`memory-ttl-drop.md`](memory-ttl-drop.md) (`needs_archive`).  
스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
경로: [`object-store-content-ref.md`](object-store-content-ref.md) (`aura-content` · `archive/`).  
코드: [`services/memory/src/handlers.rs`](../../services/memory/src/handlers.rs) · 매니페스트: [`../k8s/memory-archive/`](../k8s/memory-archive/).

**이 문서 범위:** 콜드 **episodic** 월 파티션 → Object Storage **Parquet** → **DETACH/DROP**.  
**Non-goals:** live S3 provision · object_gc · Soft-delete-only · short_term/audit DROP(TTL) · 상시 Deployment.

---

## 순서 (필수)

1. **export_parquet** — 파티션 행 → Parquet(유닛=stub; 라이브=COPY/pg_parquet 후속)
2. **put_object** — 버킷 `aura-content`, 키 `tenants/{tenant_id}/archive/episodic/{yyyy}/{mm}/{partition}.parquet`
3. **verify** — Put 성공(etag) 없으면 **DETACH/DROP 금지**
4. **참조 이전** — 행의 `content_ref.key`를 모두 `memory_content_refs(ref_kind='archive', ref_id=<parquet 키>)`에 등록
5. **detach** — `ALTER TABLE memory_items_episodic DETACH PARTITION …` (떼는 순간 GC의 `memory_items` 조회에서 사라지므로 참조 이전이 먼저)
6. **drop** — `DROP TABLE IF EXISTS … RESTRICT` (CASCADE 자동화 금지)

TTL이 `needs_archive`로 넘긴 대상만(또는 동일 콜드 판정) 처리. 핫 창 안이면 `skip_hot`.

### 완료 조건 (구현 PR의 필수 항목)

- [ ] 참조 이전과 DETACH/DROP이 **같은 트랜잭션** — 사이에 GC가 돌면 아카이브가 가리키는 파일이 지워진다
- [ ] DROP 전에, 파티션 lock 뒤 "파티션의 distinct `content_ref.key` 수 = 등록한 참조 수"를 확인, 다르면 DROP 금지
- [ ] 참조 등록이 `content_ref_object_deleted`로 거부되면 DROP 금지(이미 삭제 대기 중인 파일)
- [ ] 아카이브 파일을 지우는 기능은 해당 `memory_content_refs`도 지운다
- [ ] **회귀 테스트:** 아카이브 → DROP → 91일 뒤 GC → 참조 파일이 남아 있음
- [ ] 24개월이 지난 `episodic`을 recall에서 언제 빼는지 결정([`memory-ttl-policy.md`](memory-ttl-policy.md))

규칙: [`content-object-lifecycle.md`](content-object-lifecycle.md).

---

## 실행 형태

| 필드 | 값 |
|------|-----|
| 실행 | **CronJob** `aura-memory-archive-cron` → `/aura-memory-archive` |
| 이미지 | `aura/memory-batch` |
| 주기 | UTC 일 1회 · `Forbid` |
| 이벤트 | `aura.events.memory.archived` / `.error` |
| 상시 파드 | **없음** |

입력: `tenant_id` · `payload.partitions[]` (`name` · `upper_bound` · 선택 `row_count`).  
성공 본문 `type: memory.archived`.  
이름 허용: `memory_items_episodic_YYYY_MM` 만.  
PG: Pooler only.

---

## Commands

```bash
bash deploy/scripts/check-memory-archive.sh
cargo test -p aura-memory --lib wire_handlers
```
