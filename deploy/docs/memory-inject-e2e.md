# Memory inject E2E (lab · seed → recall → agent)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #9 · §6.3.  
주입 수치: [`agent-inject-contract.md`](agent-inject-contract.md).  
스위트: [`lab-e2e-suite.md`](lab-e2e-suite.md) stage B.  
내부: [`../../services/memory/DESIGN.md`](../../services/memory/DESIGN.md) · [`../../services/agent-invoke/`](../../services/agent-invoke/).

**이 문서 범위:** orbstack lab에서 **unique marker**를 short_term에 seed → live recall → Gateway invoke → 스트림/`mem:`로 inject 증거.  
**Non-goals:** 전체 hybrid RRF/HNSW 회귀 · capture JetStream P4 본배선 · Playwright · port-forward.

**Seed 경로 (lab):** `memory_items` 없으면 [`../sql/memory_items.sql`](../sql/memory_items.sql) ensure → 월 PARTITION → Pooler `INSERT` (capture publish 본배선=후속 P4 — [`memory-capture-inline-pipeline.md`](memory-capture-inline-pipeline.md)).  
Seed·recall는 **live PG/Pooler**를 탄다.

---

## 전제

| 항목 | 값 |
|------|-----|
| 클러스터 | orbstack · ns `aura` |
| PG | `aura-pg-pooler` · Secret `aura-pg-app` · ConfigMap `aura-pg-dsn` |
| Recall | `aura-memory-recall` Service HTTP (rpc-bridge) |
| Gateway | in-cluster DNS · **port-forward 금지** |
| Session | smoke 고정 `session_id` (short_term 슬롯) |

---

## 성공 기준

| # | 단계 | 기대 |
|---|------|------|
| 1 | Pooler INSERT short_term + marker `M` | COMMIT |
| 2 | `POST` recall (tenant + session + `principal_id` · query에 `M`을 넣지 않음 — recall이 query를 되풀이한 항목을 뺀다) | `items[]`에 `M` |
| 3 | `POST /v1/agent/invoke` 동일 session (질문에 `M` 없음) | **202** · UUIDv7 |
| 4 | SSE | `mem:`…`M`… 또는 token/RAW에 marker · terminal `RUN_FINISHED`/`run.completed` |

---

## 검증

```bash
SMOKE_MEMORY_INJECT_E2E_STATIC=1 bash deploy/scripts/smoke-memory-inject-e2e.sh
bash deploy/scripts/smoke-memory-inject-e2e.sh
```
