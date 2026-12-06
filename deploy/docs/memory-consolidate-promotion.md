# memory_type 승격 규칙 (M4) — **DEPRECATED**

> **2026-12-06 퇴역:** 유형 승격 CronJob/`promote_once` 사다리는 capture topic LTM(`persist_capture_result`)에 **흡수**됐다. 정본: [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md) · ARCHITECTURE §5. 본 문서는 역사·게이트 잔여용.

계약(구): [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #7 · **§5** · §3.2 `aura.tasks.memory.consolidate`.  
일정: [ROADMAP.md](../../ROADMAP.md) M4 · **결정 로그 2026-12-06**.  
코드: [`services/memory/src/promote.rs`](../../services/memory/src/promote.rs) (라이브러리 잔존 · 제품 CronJob 경로 제거).

**이 문서 범위(구):** 허용 전이·사유·물리 연산(soft_close+INSERT)·유사도 단독 금지 수치/규칙을 **고정**.  
**Non-goals:** LLM extract 본문 · graph node/edge 쓰기 · TTL/archive · live Pooler DSN.

수치·전이 출처: ARCHITECTURE §5 (topic LTM 재정의 후 승격 사다리 **비적용**).

---

## 불변식 (성공 기준)

- **`aura.tasks.memory.consolidate`만** `memory_type`을 바꾼다 (승격·병합·soft 삭제).
- **유사도 점수만으로** `memory_type`을 바꾸지 않는다 (`reason=similarity_only` · reason 누락+score → 거부).
- store / embed / recall / capture는 유형을 **생성·인덱싱·조회**만 하고 **승격하지 않는다**.

---

## 허용 전이 (M4 고정)

| from | to | 비고 |
|------|-----|------|
| `short_term` | `episodic` | 세션 경계 등 |
| `episodic` | `long_term` | 오래 참인 사실·선호 |
| `episodic` | `semantic` | 개념·관계 (graph 합류는 후속) |

**금지:** `short_term`→`long_term`/`semantic`(건너뛰기) · 역방향 · `long_term`↔`semantic` · 동일 유형 «승격» · in-place `UPDATE memory_type`.

---

## 사유 (reason)

| reason | 의미 | 추가 조건 |
|--------|------|-----------|
| `session_boundary` | 세션/턴 경계 정리 | — |
| `recurrence` | 반복 증거 승격 | `evidence_count` **≥ 3** (M4 고정) |
| `llm_extract` | consolidate LLM 추출 결과 | — |
| `operator` | 운영/수동 | — |

**금지 reason:** `similarity_only`. 유사도는 후보 순위용 **보조 신호**일 수 있으나 단독 트리거 불가.

---

## 물리 연산 (LIST 파티션)

`memory_items`는 `PARTITION BY LIST (memory_type)` 이므로 **행의 `memory_type`을 UPDATE하지 않는다**.

| 단계 | op | 의미 |
|------|-----|------|
| 1 | `soft_close` | 원본 `(id, from_type, created_at)`에 `valid_until=now()` (`SOFT_CLOSE_SQL`) |
| 2 | `insert_promoted` | 새 행 `to_type` INSERT · `supersedes_id` = 원본 `id` (`INSERT_PROMOTED_SQL` · id=`gen_random_uuid`) |

한 트랜잭션: LOAD source → soft_close → insert_promoted. in-place `UPDATE memory_type` **금지**.  
쓰기 소유: `svc-memory` consolidate만 (§1 #5).

---

## 담당 태스크

| 실행 | 이벤트 |
|------|--------|
| **CronJob** `aura-memory-consolidate-cron` → `/aura-memory-consolidate` (`aura/memory-batch`) | `aura.events.memory.consolidated` / `.error` |

원본 `item_id` 미존재 → 핸들러 `status: noop` (HTTP 200) — 일일 CronJob이 `BackoffLimitExceeded`로 실패하지 않는다.  
상시 Deployment · JetStream durable consumer **없음** — [`memory-batch-cronjobs.md`](memory-batch-cronjobs.md).

---

## 관련 링크

- §5 승격 요약 · §3.2 task 표 · §6.1 쓰기 소유
- 정적 게이트: `bash deploy/scripts/check-memory-consolidate.sh`
- tests: `cargo test -p aura-memory --lib promote` · `promote_once` RecordingClient
