# Memory capture topic LTM — capture 리뉴얼 (consolidate 흡수)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #7·#9·#10 · §5 · §6.3.  
일정: [ROADMAP.md](../../ROADMAP.md) 결정 로그 (Capture LTM v1.0).  
관련: [`memory-capture-inline-pipeline.md`](memory-capture-inline-pipeline.md) (선행 inline store/embed) · [`agent-inject-contract.md`](agent-inject-contract.md) · [`memory-graph-write.md`](memory-graph-write.md) · [`memory-graph-traversal.md`](memory-graph-traversal.md).

**이 문서 범위:** multi-topic 세션용 **동적 주제 라우팅 → 요약 → 트리플 → persist(items+graph)** 로 capture를 재정의하고, 유형 승격 consolidate CronJob을 **흡수·퇴역**한다.  
**Non-goals:** 별도 Graph DB · Agent 동기 summarizer · 정기 재요약 CronJob · 온디맨드 graph drill-down tool · `memory_type` ENUM 이름 변경 · NATS store/embed/graph_write subject 부활.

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

## 요약 입력 · Summarizer (LLM Gateway)

**입력 = 턴 전사(질문+답변).** payload `recent_turns`를 `질문: …` / `답변: …` 줄로 만든다. assistant `parts`가 있으면 텍스트로 바꿀 수 있는 것만 덧붙인다 — 도구 `[도구] <name>`, A2UI `[화면] <surfaceId> 컴포넌트 N개`(본문·데이터는 넣지 않음). `recent_turns`가 없을 때만 `text`·`messages`로 폴백. **`text`(질문만)를 우선하지 않는다.**

| 호출 | 요청 | 응답(JSON) |
|------|------|-----------|
| Summarize (route + incremental) | 기존 topic 후보(`topic_id`·제목·요약 — 12개 이하면 전부, 넘으면 앞 8개(`TOPIC_CANDIDATE_TOP_N`) · 임베딩 Top-N은 topic 임베딩 도입 후) + 턴 전사 | `{topic_id: <후보 id \| null>, title, summary}` — 후보에 없는 id는 신규로 취급 · summary는 이전 요약+이번 턴을 **800자 이내로 재압축** · 사용자 요청·사용자 사실/선호·실제 얻은 결과만 |
| Triple extract | 갱신된 summary | `{triples:[{subject,subject_type,predicate,object,object_type}]}` 최대 8 · 엔티티 이름 정규화 · 에이전트 자신이 주어인 트리플 금지 |

**에이전트 자기 진술 제외.** 에이전트가 자기 능력·권한·접근·한계에 대해 한 말, 거절·사과·안내, 오류 이유는 기억하지 않는다. 한 턴의 주장일 뿐 사용자에 관한 사실이 아니고, 다음 턴에 주입되면 실제로 붙은 툴보다 우선해 버린다. 처리되지 않은 요청은 무엇을 요청했는지만 적고 `(미처리)`를 붙인다(이유 없이). 랩 실측: "접근 권한 없음" 실패 턴에서 기존 프롬프트는 에이전트 주어 트리플 3개를 만들었고, 새 프롬프트는 0개.
- 프롬프트: `SUMMARIZE_SYSTEM`·`TRIPLES_SYSTEM`에 위 규칙.
- 코드 가드: `parse_triples_reply`가 주어가 에이전트 자신(`is_self_subject` — `에이전트`·`어시스턴트`·`AI`·`챗봇`·`assistant`·`agent`·`bot` 등, 대소문자·공백 무시)인 트리플을 버린다. `노션 에이전트`처럼 수식어가 붙은 이름은 대상이 아니다.
- 주입 쪽 방어(메모리는 툴을 제한하지 않음)는 [`agent-inject-contract.md`](agent-inject-contract.md) "시스템 프롬프트 조립".

- 전송: `POST $AURA_LLM_GATEWAY_URL/v1/chat/completions` · `x-aura-tenant-id`=테넌트(쿼터·budget·billing 귀속) · model=`AURA_MEMORY_SUMMARY_MODEL`(기본 `aura-auto`) + `x-aura-route-pin: simple` · `temperature 0` · 호출당 타임아웃 20s.
- **TX 밖**에서 먼저 호출하고 결과만 `persist_capture_result` 단일 TX로 쓴다.
- 이미 처리한 `turn_id`면 LLM을 부르지 않고 noop(재전달 비용 0).
- **폴백(장애):** `AURA_LLM_GATEWAY_URL` 미설정 · HTTP 오류 · 타임아웃 · JSON 파싱 실패 → 결정적 라우팅/요약(lab/offline 규칙)으로 대신해 persist는 막지 않는다. 폴백도 입력은 턴 전사 · 제목은 **질문**에서 만든다. Triple 실패만 나면 규칙 추출로 대신한다. 결과 envelope `summarizer: "llm" | "fallback"`.

## 요청 시 재요약 (세션 제목·요약)

`POST /v1/chat/sessions/:id/resummarize`(소유자) — `memory_chat_messages` 원문 전체를 Summarizer에 한 번 넣어 `memory_chat_sessions.title/summary`를 다시 쓴다(모델·프롬프트 교체 · 틀어진 요약 정리). **정기 CronJob 아님**(consolidate 퇴역 취지). LLM 불가면 503 — 결정적 폴백으로 덮어쓰지 않는다. topic LTM(topic·items·graph) 재구축은 후속.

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

- `services/memory/src/{capture,summarizer,persist,topic_summaries,store,graph,embed}.rs`
- `deploy/sql/memory_topic_summaries.sql`
- `deploy/k8s/memory-capture/` · batch CronJobs (consolidate 제외)
