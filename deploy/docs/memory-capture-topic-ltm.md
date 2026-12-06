# Memory capture topic LTM — capture 리뉴얼 (consolidate 흡수)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #7·#9·#10 · §5 · §6.3.  
일정: [ROADMAP.md](../../ROADMAP.md) 결정 로그 (Capture LTM v1.0).  
관련: [`memory-capture-inline-pipeline.md`](memory-capture-inline-pipeline.md) (선행 inline store/embed) · [`agent-inject-contract.md`](agent-inject-contract.md) · [`memory-graph-write.md`](memory-graph-write.md) · [`memory-graph-traversal.md`](memory-graph-traversal.md).

**이 문서 범위:** multi-topic 세션용 **동적 주제 라우팅 → 요약 → 트리플 → persist(items+graph)** 로 capture를 재정의하고, 유형 승격 consolidate CronJob을 **흡수·퇴역**한다.  
**Non-goals:** 별도 Graph DB · Agent 동기 summarizer · 온디맨드 graph drill-down tool · `memory_type` ENUM 이름 변경 · NATS store/embed/graph_write subject 부활.

---

## 파이프라인

```
agent_invoke (턴 종료)
  → aura.tasks.memory.capture
  → Load memory_topic_summaries (session)
  → LLM Gateway Summarizer (route + incremental summary)
  → LLM Gateway Triple extract
  → persist_capture_result (one TX: topic + items + nodes/edges)
  → embed (non-short_term)
  → aura.events.memory.capture.done
```

| 단계 | 규칙 |
|------|------|
| Load | `session_id`의 topic 목록; 개수 임계 초과 시 title/summary 임베딩 Top-N만 summarizer에 전달 |
| Summarize | 기존 주제 회귀·병합 **또는** 신규 `topic_id`/`topic_title`; compaction 토큰 임계 |
| Triple | schema-less SPO; 엔티티 이름 정규화 프롬프트 |
| Persist | **단일** `with_tenant_tx` — SQL은 persist/store/graph 모듈만 (capture.rs 인라인 SQL 금지) |
| Embed | `short_term` 스킵 · 활성 `BAAI/bge-m3:1` |

---

## 4유형 (topic LTM · ENUM 유지)

| `memory_type` | 의미 | SoR |
|---------------|------|-----|
| `short_term` | 세션 활성 topic **스냅샷** (원문 턴 금지 · embed 금지) | `memory_items` |
| `episodic` | topic **누적 서사**; `metadata.topic_id` 필수 | `memory_items` |
| `long_term` | 주제 무관 **원자 사실** | `memory_items` |
| `semantic` | **정본 = nodes/edges**; item은 그래프 파생 verbalization | nodes/edges + 선택 item |

`memory_topic_summaries` = 라우팅/커서 SoR (5번째 `memory_type` 아님 · inject 직접 소스 아님).

**금지:** CronJob/`promote_once` 승격 사다리 · 유사도만으로 유형 변경 · store만 성공·graph 생략.

---

## Persist 통합

외부 진입: **`aura.tasks.memory.capture`만**.  
API: `persist_capture_result` — topic UPSERT + items + graph MERGE 동일 TX.  
제품 런타임에서 단독 `graph_write` / consolidate promote hop **없음**.

---

## Recall / graph

- Inject 슬롯·토큰 예산 불변 ([`agent-inject-contract.md`](agent-inject-contract.md)).
- 턴 시작 hybrid → 시드에서 **방어적 1–2홉** walk만 ([`memory-graph-traversal.md`](memory-graph-traversal.md)).
- Agent 온디맨드 n-hop drill-down = ROADMAP 갭 (본 문서 비범위).

---

## 배치

| 태스크 | 상태 |
|--------|------|
| consolidate **유형 승격** | **퇴역** |
| ttl / archive / object_gc | **유지** (CronJob UTC 일 1회) |

---

## 게이트

```bash
bash deploy/scripts/check-memory-capture.sh
bash deploy/scripts/check-memory-topic-ltm.sh
cargo test -p aura-memory --lib
```

---

## 관련 경로

- `services/memory/src/{capture,persist,topic_summaries,store,graph,embed}.rs`
- `deploy/sql/memory_topic_summaries.sql`
- `deploy/k8s/memory-capture/` · batch CronJobs (consolidate 제외)
