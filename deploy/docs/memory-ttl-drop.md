# `aura.tasks.memory.ttl` — 월 파티션 DROP (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #8 · §3.2 · **§6.2.2**.  
수치 정본: [`memory-ttl-policy.md`](memory-ttl-policy.md) (M1).  
스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
코드: [`services/memory/src/ttl.rs`](../../services/memory/src/ttl.rs) · 매니페스트: [`../k8s/memory-ttl/`](../k8s/memory-ttl/).

**이 문서 범위:** 만료 **short_term** / **audit** 월 파티션 **DROP**; 콜드 **episodic**는 archive 조율(`needs_archive`).  
**Non-goals:** Parquet archive 본문 · Soft-delete-only 대량 `DELETE` · live 클러스터 apply 필수 · `DROP … CASCADE` 자동화 · 상시 Deployment.

---

## 판정 (재고정 금지 — M1 수치)

파티션 exclusive upper bound `U`, 기준 `now()`(UTC):

| kind | 핫 | 액션 |
|------|----|------|
| `short_term` | 14일 | `U <= now()-14d` → **DROP** |
| `audit` | 12개월 | `U <= now()-12mo` → **DROP** |
| `episodic` | 24개월 | 핫 밖 → **`needs_archive`** 보고만 (이 job은 DROP 금지 — archive job이 적재 확인 후 DROP) |

금지: Soft delete만으로 핫 파티션 방치 · 미등록 테이블명 DROP · `CASCADE`.

---

## 실행 형태

| 필드 | 값 |
|------|-----|
| 실행 | **CronJob** `aura-memory-ttl-cron` → `/aura-memory-ttl` |
| 이미지 | `aura/memory-batch` |
| 주기 | UTC 일 1회 (`0 0 * * *`) · `concurrencyPolicy: Forbid` |
| 이벤트 | `aura.events.memory.ttl.done` / `.error` |
| 상시 파드 | **없음** |

대상: DB 카탈로그(`pg_inherits`)에서 세 부모(`short_term` · `episodic` · `audit`)의 월 파티션을 읽는다 — 이름을 추정하지 않는다.  
이름 허용: `memory_items_short_term_YYYY_MM` · `memory_items_episodic_YYYY_MM` · `memory_audit_YYYY_MM`. 이름의 월과 카탈로그 경계가 정확히 같아야 한다. 아니면 건드리지 않고 `skipped`로 보고.  
성공 본문 `type: memory.ttl.done` · `payload.{dropped[{name,kind,rows}],needs_archive,kept,skipped,failed}`.  
실패: 파티션 하나의 실패가 나머지를 막지 않는다. `failed`가 있으면 `memory.ttl.error` · exit 1. DB 미설정 = 503 · exit 1(성공으로 끝나지 않음).  
잠금: 파티션마다 한 트랜잭션 · `SET LOCAL lock_timeout = '5s'` · 못 얻으면 다음 실행에서 재시도.  
이벤트: `NATS_URL`로 JetStream 발행(ack 확인). 발행 실패는 경고 로그 — DROP은 이미 커밋됐고 Job 로그가 기록이다.  
미리보기: `AURA_TTL_DRY_RUN=1` → `would_drop`만 보고(DROP·이벤트 없음).  
파티션 ensure(`memory_partitions_ensure.sql`)는 같은 14일 조건으로 만료된 `short_term` 월을 다시 만들지 않는다.  
PG: **Pooler only**. DDL은 테넌트 RLS 밖(파티션 공유 스키마).

Subject 이름 `aura.tasks.memory.ttl`는 이벤트/문서 식별용으로 유지(JetStream durable consumer **아님**).

---

## Commands

```bash
bash deploy/scripts/check-memory-ttl.sh
cargo test -p aura-memory --lib ttl
```
