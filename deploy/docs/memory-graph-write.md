# 그래프 구축(쓰기) — nodes/edges INSERT · valid_until · 엔티티 추출

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #5 · #15 · **§6.2.4**.  
일정: [ROADMAP.md](../../ROADMAP.md) M4 «그래프 구축(쓰기)».  
읽기(walk): [`memory-graph-traversal.md`](memory-graph-traversal.md).  
DDL: [`../sql/memory_nodes_edges.sql`](../sql/memory_nodes_edges.sql).  
구현: [`../../services/memory/src/graph.rs`](../../services/memory/src/graph.rs) · handler `handle_graph_write_request`.

**이 문서 범위:** `memory_nodes`/`memory_edges` **쓰기** SoR · UPSERT/INSERT/`valid_until` expire · 엔티티 추출→반영 경로.  
**Non-goals:** 방어적 walk 재구현 · consolidate 유형 승격 · Admin UI · live sqlx Pooler · live LLM NER.

---

## SoR

| 항목 | 소유 |
|------|------|
| `memory_nodes` / `memory_edges` INSERT·UPDATE | **`svc-memory` `graph` 모듈만** (§1 #5) |
| 순회(walk) 한도 | 불변 — `GRAPH_MAX_DEPTH=2` 등 ([`memory-graph-traversal.md`](memory-graph-traversal.md)) |
| 엔티티 추출 | 구조화 payload 우선 · 휴리스틱 `[[Type:Name]]` / `[[A:x]]-rel->[[B:y]]` (스모크) · live LLM=후속 |

---

## SQL

| 상수 | 동작 |
|------|------|
| `UPSERT_NODE_SQL` | `INSERT … ON CONFLICT (tenant_id, entity_type, name) DO UPDATE` |
| `INSERT_EDGE_SQL` | directed edge + `valid_from`/`valid_until` |
| `EXPIRE_EDGE_SQL` | `valid_until = now()` — 핫 partial(`valid_until IS NULL`)에서 제외 |
| `EXPIRE_FACT_EDGE_SQL` | 닫힌 사실이 그 대화에 남긴 edge를 만료 — [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md) «사실 합치기 · 교체» |

GUC: `withTenantTx` → `set_config('app.tenant_id', $1, true)`.

---

## 엔티티 추출 → 반영

1. `extract_from_payload` — `entities[]`/`edges[]`/`expire_edge_ids[]` 또는 `text` 휴리스틱.
2. `write_graph` — 한 트랜잭션에서 node UPSERT → edge INSERT → (선택) expire.
3. Handler `handle_graph_write_request` → `type: memory.graph_write.done` · `status: accepted` (RecordingClient; live sqlx=후속).

금지: capture/agent에서 nodes/edges 직접 SQL · `WITH RECURSIVE` 쓰기 · walk 한도 변경.

---

## 게이트

```bash
bash deploy/scripts/check-memory-graph-write.sh
bash deploy/scripts/check-memory-graph-traversal.sh
cargo test -p aura-memory --lib graph
```

---

## 관련 링크

- §6.2.4 walk · DESIGN graph 절 · ROADMAP M4
