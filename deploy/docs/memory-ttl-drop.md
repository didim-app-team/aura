# `aura.tasks.memory.ttl` — 월 파티션 DROP (M4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #8 · §3.2 · **§6.2.2**.  
수치 정본: [`memory-ttl-policy.md`](memory-ttl-policy.md) (M1).  
스케줄: [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).  
코드: [`services/memory/src/ttl.rs`](../../services/memory/src/ttl.rs) · 매니페스트: [`../k8s/memory-ttl/`](../k8s/memory-ttl/).

**이 문서 범위:** 만료 **short_term** / **audit** 월 파티션 **DROP**; 콜드 **episodic**는 archive 조율(`needs_archive`); 만료 **`agent_checkpoints`**(14일)와 참여자 원장(97일) 삭제.  
**Non-goals:** Parquet archive 본문 · Soft-delete-only 대량 `DELETE` · live 클러스터 apply 필수 · `DROP … CASCADE` 자동화 · 상시 Deployment · object GC.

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
이름 허용: `memory_items_short_term_YYYY_MM` · `memory_items_episodic_YYYY_MM` · `memory_audit_YYYY_MM`. 이름의 월·**실제 부모**·스키마(`public`)·경계가 모두 맞아야 한다. 아니면 건드리지 않고 `skipped`로 보고.  
성공 본문 `type: memory.ttl.done` · `payload.{dropped[{name,kind,rows}],needs_archive,kept,skipped,failed,checkpoints:{deleted,would_delete,ledger_deleted,ledger_would_delete,deferred_tenants,incomplete,failed}}`. 보고와 로그에는 건수만 남긴다.

체크포인트: `created_at`이 14일 지난 행만 지운다. 같은 트랜잭션에서 원장을 upsert한다. 원장은 `last_seen_at` 97일. `tenant_meta`가 아니라 `agent_checkpoint_tenants`를 돈다. 테넌트 GUC를 켠 뒤 지우며, 스키마·소유자·RLS 정책이 기대와 다르면 0건 성공으로 넘기지 않는다. `approved`/`running` 파기가 있는 테넌트는 건너뛴다. `compliance.reerase`가 끝나지 않았으면 체크포인트와 원장을 지우지 않고 실패한다. 미리보기 `AURA_TTL_DRY_RUN=1`은 대상 수만 보고한다. 코드 [`services/memory/src/checkpoint_ttl.rs`](../../services/memory/src/checkpoint_ttl.rs).  
실패: 파티션 하나의 실패가 나머지를 막지 않는다. `failed`가 있으면 `memory.ttl.error` · exit 1. DB 미설정 = 503 · exit 1(성공으로 끝나지 않음).  
잠금: 파티션마다 한 트랜잭션 · `SET LOCAL lock_timeout = '5s'` · 부모→파티션 순으로 `ACCESS EXCLUSIVE` → 같은 **OID**를 다시 읽어 이름·부모·경계가 그대로일 때만 DROP(`partition_changed_since_listing`). 못 얻으면 다음 실행에서 재시도.  
RLS·권한: DROP은 테이블 소유자여야 하고, 아니면 `failed`. `rows`는 전 테넌트 합계 — 파티션에 RLS가 켜져 행이 가려지면 틀린 수 대신 `null`. 부모의 파티션이 하나도 안 보이면 `no_partitions_visible`로 실패한다(엉뚱한 DB를 "할 일 없음"으로 넘기지 않음).  
이벤트: `NATS_URL`로 JetStream 발행(ack 확인). 발행 실패는 경고 로그 — DROP은 이미 커밋됐고 Job 로그가 기록이다.  
미리보기: `AURA_TTL_DRY_RUN=1` → `would_drop`만 보고(DROP·이벤트 없음). 값은 `1/true/yes/on`·`0/false/no/off`(대소문자·앞뒤 공백 무시) — 그 밖의 값은 빈 값도 포함해 아무것도 하지 않고 exit 2.  
파티션 ensure(`memory_partitions_ensure.sql`)는 같은 14일 조건으로 만료된 `short_term` 월을 다시 만들지 않는다. **배포 순서:** 이 SQL이 이미지보다 먼저 — `apply-ghcr-pin.sh`가 DDL → CronJob 매니페스트(`NATS_URL`) → 이미지 순으로 적용한다.  
PG: **Pooler only**. DDL은 테넌트 RLS 밖(파티션 공유 스키마).

Subject 이름 `aura.tasks.memory.ttl`는 이벤트/문서 식별용으로 유지(JetStream durable consumer **아님**).

---

## Commands

```bash
bash deploy/scripts/check-memory-ttl.sh
cargo test -p aura-memory --lib ttl
bash deploy/scripts/smoke-memory-lifecycle.sh   # 랩 · 임시 DB · 실제 Pooler
```
