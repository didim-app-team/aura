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
| Changed facts (알려진 사실이 있을 때만) | **사용자가 이번 턴에 한 말만** + 알려진 사실(그 사용자의 유효한 사실 · 한 줄에 하나씩 `{no,subject,predicate,object}` · 최대 40개 · 질문과 단어가 겹치는 것 먼저). 요약과 답변은 넣지 않는다 | `{changes:[{no,object,object_type,quote}]}` — `no`=사실 번호, `object`=새 값, `quote`=바뀌었다고 말한 부분의 원문 |
| User facts | **사용자가 이번 턴에 한 말만** + 알려진 사실(앞 단계의 변경 반영) | `{triples:[{subject,subject_type,predicate,object,object_type}]}` 최대 8 · 사용자와 사용자가 알려 준 사람·일의 **새 사실만** · 요청 기록·한 번뿐인 약속·예정·잠깐 있는 곳 제외 |
| Other facts | 갱신된 summary + 이번 턴 전사 + 알려진 사실 | 같은 형태 · 조회하거나 만든 결과에서 나온 일·문서·조직의 사실 · **사용자·가족이 주어인 것은 코드가 버린다**(`is_about_user`) · 날씨·시세·일반 상식 제외 · 에이전트 자신이 주어인 트리플 금지 |

**에이전트 자기 진술 제외.** 에이전트가 자기 능력·권한·접근·한계에 대해 한 말, 거절·사과·안내, 오류 이유는 기억하지 않는다. 한 턴의 주장일 뿐 사용자에 관한 사실이 아니고, 다음 턴에 주입되면 실제로 붙은 툴보다 우선해 버린다. 처리되지 않은 요청은 무엇을 요청했는지만 적고 `(미처리)`를 붙인다(이유 없이). 랩 실측: "접근 권한 없음" 실패 턴에서 기존 프롬프트는 에이전트 주어 트리플 3개를 만들었고, 새 프롬프트는 0개.
- 프롬프트: `SUMMARIZE_SYSTEM`·`TRIPLES_SYSTEM`에 위 규칙.
- 코드 가드: `parse_triples_reply`가 주어가 에이전트 자신(`is_self_subject` — `에이전트`·`어시스턴트`·`AI`·`챗봇`·`assistant`·`agent`·`bot` 등, 대소문자·공백 무시)인 트리플을 버린다. `노션 에이전트`처럼 수식어가 붙은 이름은 대상이 아니다.
- 주입 쪽 방어(메모리는 툴을 제한하지 않음)는 [`agent-inject-contract.md`](agent-inject-contract.md) "시스템 프롬프트 조립".

- 전송: `POST $AURA_LLM_GATEWAY_URL/v1/chat/completions` · `x-aura-tenant-id`=테넌트(쿼터·budget·billing 귀속) · model=`AURA_MEMORY_SUMMARY_MODEL`(기본 `aura-auto`) + `x-aura-route-pin: simple` · `temperature 0` · 호출당 타임아웃 20s.
- **TX 밖**에서 먼저 호출하고 결과만 `persist_capture_result` 단일 TX로 쓴다.
- 이미 저장한 `turn_id`면 LLM을 부르지 않고 noop(재전달 비용 0).
- **폴백(장애):** `AURA_LLM_GATEWAY_URL` 미설정 · 4xx(408·429 제외) · JSON 파싱 실패, 그리고 **한 번 더 시도해도** 연결 실패·타임아웃·5xx·429 → 결정적 라우팅/요약(lab/offline 규칙)으로 대신해 persist는 막지 않는다. 폴백도 입력은 턴 전사 · 제목은 **질문**에서 만든다. **사실은 규칙으로 대신 뽑지 않는다** — 요약에는 답변 내용이 섞여 있어 에이전트의 말이 사용자의 사실이 될 수 있다. 한 호출만 실패하면 다른 호출의 사실은 저장한다(규칙 추출은 LLM이 설정되지 않은 lab/offline에서만). 모델이 빈 결과를 `[]`로만 답해도 정상으로 읽는다. 결과 envelope `summarizer: "llm" | "fallback"`.

## 실패 · 재시도 · 중복 방지

JetStream은 같은 메시지를 두 번 줄 수 있으므로 **메시지는 한 번 이상, 저장은 한 번**이 원칙이다. 워커는 `crates/aura-js-worker`.

| 실패 | 처리 |
|------|------|
| 일시 오류 — DB 연결·잠금·없는 테이블, 핸들러 패닉 | 10초 · 60초 · 300초 뒤 다시(모두 4번 · `AURA_TASK_RETRY_S`) → 그래도 실패하면 `AURA_DLQ` |
| LLM 연결 실패·타임아웃·5xx·429 | 한 번만 다시 시도하고, 또 실패하면 위 폴백으로 저장(대화 원문이 요약 품질보다 중요) |
| DB가 데이터를 거절(SQLSTATE 22·23) | 다시 해도 같으므로 바로 `AURA_DLQ` |
| 형식 오류(JSON·`tenant_id`·본문 없음) · 대화 소유자가 다름 · 이미 파기한 대화(`session_erased`) | 바로 종료하고 오류 이벤트만 남긴다. **DLQ에 넣지 않는다**(고칠 수 없거나, 보관하면 안 되는 내용) |

- DLQ subject는 `aura.dlq.tasks.memory.capture`, `may_have_run`은 항상 `false` — 다시 넣어도 중복되지 않는다([`dlq-replay.md`](dlq-replay.md)).
- 오류 이벤트는 포기할 때 한 번만 낸다. `id`·`tenant_id`·`error`만 담고 대화 내용은 담지 않는다.
- **한 번에 한 건만** 받아 온다. 미리 받아 두면 기다리는 동안 `AckWait`가 지나 다시 전달된다. 처리 중에는 `AckWait`의 1/3마다 연장하고, 5분을 넘기면 멈춘 것으로 보고 프로세스를 끝낸다(다른 파드가 이어받음).
- **저장 여부는 턴으로 판단한다.** `persist_capture_result`가 대화 단위 잠금을 잡고 그 `turn_id`의 행이 있는지 본다. topic의 마지막 턴만 보면, 다음 턴이 저장된 뒤 다시 전달된 옛 턴을 못 알아본다. `turn_id`와 `id`가 모두 없으면 본문 해시를 쓴다.
- 요약하는 사이 다른 턴이 같은 topic을 바꿨으면(`turn_count` 비교) 덮어쓰지 않고 처음부터 다시 한다.
- 재시도하는 동안 다음 턴이 먼저 저장될 수 있다. 대화 기록은 저장한 시각이 아니라 **요청한 시각** 순으로 보인다.
- `session_id`가 없는 실행은 각각 별도의 대화(`session_id` = `turn_id`)로 저장한다.
- **SIGTERM(배포·재시작)을 받으면** 새 메시지를 받지 않고, 하던 것만 끝낸 뒤 종료한다. 그 사이 도착한 메시지는 바로 돌려보낸다. 종료 유예(30초) 안에 못 끝내면 중단되고 다음 파드가 다시 처리한다(저장은 한 번).

검증: `bash deploy/scripts/smoke-memory-capture-retry.sh`(로컬 nats-server·PostgreSQL·PgBouncer · 클러스터 불필요).

## 사실 합치기 · 교체

같은 사실은 여러 턴에서 다시 나온다. 구현 `services/memory/src/facts.rs`, 판단은 `persist_capture_result`의 같은 TX 안에서 사용자 단위 잠금을 잡고 한다.

**범위.** 같은 테넌트의 같은 사용자(`principal_id`) — 대화가 달라도 합친다. 사용자가 없는 실행은 그 대화 안에서만. 다른 사용자의 사실은 합치지도 닫지도 않는다.

**같은 사실 = 한 행.** `주어 관계 목적어` 문장이 대소문자·공백만 빼고 같으면 같은 사실이다(엔티티 유형은 LLM이 매번 다르게 붙이므로 보지 않음). 이미 있으면 item·node·edge를 새로 만들지 않고 다시 임베딩하지도 않는다. 뜻만 비슷한 문장은 합치지 않는다 — 대신 알려진 사실을 LLM에 보여 새로 안 것만 받는다.

**모델이 잘못 나눈 사실은 버린다.** 작은 모델은 알려진 사실을 다시 내보내거나 `{사용자 거주지, 은, 서울}`처럼 엉뚱한 곳에서 나눈다. 그래서 `parse_triples_reply`가 관계가 조사뿐인 것과, 띄어쓰기·조사·나눈 위치만 다른 알려진 사실을 버린다. 관계가 조사뿐인 채로 이미 저장된 행은 LLM에 보여 주지 않는다(같은 모양을 따라 하므로).

**사용자의 사실은 사용자가 한 말에서만 나온다.** 에이전트가 "우유 알레르기가 있으십니다"처럼 잘못 말해도 기억이 되지 않게, 사용자 사실을 뽑는 호출에는 답변과 요약을 넣지 않는다. 요약에도 에이전트가 사용자에 대해 한 말은 적지 않는다(`SUMMARIZE_NOTE` — 이 부분은 프롬프트에만 달려 있다). 대신 되묻는 말에 "응"이라고만 답한 사실은 놓친다. 요청·질문뿐인 턴은 알려 준 것이 없으므로 변경·사용자 사실 호출을 건너뛴다(`tells`).

**물어본 것은 사용자의 사실이 아니다.** 새 사실의 목적어가 이번 턴의 요청·질문에만 나오면 저장하지 않는다(`only_asked` — "우유 알레르기 증상 알려줘"로 사용자에게 우유 알레르기가 생기지 않게). 다음은 저장한다: 다른 문장에서 말한 것, 요청 앞에 말한 것("새우 알레르기 있는데 메뉴 추천해줘"), 계속 지켜 달라는 요청("앞으로 답변은 항상 표로").

**바뀐 사실은 확실할 때만 닫는다.** 다음을 **모두** 만족할 때 옛 사실에 `valid_until`을 넣고, 새 사실의 `supersedes_id`로 잇는다. 그 사실의 edge도 닫는다.

| 조건 | 이유 |
|------|------|
| LLM이 `changes`에서 번호로 그 사실을 지목 | 주어·관계가 같아도 둘 다 참일 수 있다(좋아하는 것이 늘어남) |
| 목적어가 다름. 주어와 관계는 LLM의 글자가 아니라 **그 번호의 사실**에서 가져온다 | LLM이 주어·관계를 다르게 적어도 같은 사실로 이어짐 |
| **사용자가 이번 턴에** 바뀌었다고 말함: LLM이 옮긴 원문(`quote`)이 실제로 있고, 새 목적어가 그 안에 있으며, 그 문장이 요청·질문·예정·지난 일이 아님(`stated`) | 낱말만 나온 것("서울 날씨 알려줘")이나 답변·요약의 추측으로 닫지 않음 |
| 옛 사실이 이번 턴보다 먼저 말한 것 | 재시도로 늦게 처리된 옛 턴이 새 사실을 닫지 않음 |

하나라도 아니면 옛 사실을 닫지 않는다. **놓치는 편이 잘못 닫는 것보다 낫다**(예: "부산"이라고 말했는데 LLM이 "부산광역시"로 적으면 닫지 않음). 사용자가 말하지 않은 새 값은 저장하지도 않는다 — 답변이 사용자를 잘못 안 경우가 대부분이다.

- 닫힌 사실이 요약에서 다시 나오면 저장하지 않는다. 사용자가 되돌아간 경우(서울 → 부산 → 서울)는 위 조건으로 지금 사실을 닫을 때만 새 행으로 저장한다.
- 닫힌 행은 지우지 않는다. recall·임베딩·그래프 탐색에서만 빠지고, 파기 대상에는 그대로 들어간다.
- `compliance.erase` 승인 뒤 유예 중에는 승인 전 사실과 합치지 않는다(`memory_same_erase_side`) — 합치면 새로 말한 사실까지 지워진다.
- item `metadata.fact` = `{subject,subject_type,predicate,object}`(처음 저장한 값을 유지). 이 값이 없는 옛 행은 LLM에 보여 주지 않으며, 같은 사실이 다시 나올 때 채워진다. 그 전에는 닫히지 않는다.
- 파기를 기다리는 사실도 LLM에 보여 주지 않는다. 승인 뒤 다시 말하면 새 사실로 저장해야 남는다.
- 이미 중복 저장된 행을 한꺼번에 정리하지 않는다. 다만 옛 사실을 닫을 때는 같은 문장의 복사본을 모두 닫는다.
- 변경 판단을 따로 부르는 이유: 이어지는 요약에는 옛 내용이 남을 수 있어("서울에 거주하며 … 부산으로 이전"), 함께 보여 주면 모델이 옛 값으로 되돌린다.
- 요청·질문·예정은 문장 끝과 낱말로 가리므로, 한 문장에 섞어 말하면("부산으로 이사했는데 맛집 추천해줘") 옛 사실을 닫지 않고 새 사실을 나란히 저장한다.
- 다른 사람 이야기, 여행·방문, 종류가 다른 값을 바뀐 사실로 보지 않는 것은 프롬프트에만 달려 있다. 모델이나 프롬프트를 바꾸면 실제 모델 시험을 여러 번 돌린다: `AURA_LLM_GATEWAY_URL=… cargo test -p aura-memory --test facts_model -- --ignored`(저장하지 않음 · 호출마다 새 테넌트라 응답 캐시에 걸리지 않음).

## 요청 시 재요약 (세션 제목·요약)

`POST /v1/chat/sessions/:id/resummarize`(소유자) — `memory_chat_messages` 원문 전체를 Summarizer에 한 번 넣어 `memory_chat_sessions.title/summary`를 다시 쓴다(모델·프롬프트 교체 · 틀어진 요약 정리). **정기 CronJob 아님**(consolidate 퇴역 취지). LLM 불가면 503 — 결정적 폴백으로 덮어쓰지 않는다. topic LTM(topic·items·graph) 재구축은 후속.

---

## 4유형 (topic LTM · ENUM 유지)

| `memory_type` | 의미 | SoR |
|---------------|------|-----|
| `short_term` | 세션 활성 topic **스냅샷** (원문 턴 금지 · embed 금지) | `memory_items` |
| `episodic` | topic **누적 서사**; `metadata.topic_id` 필수 · topic당 **한 행**(이어지면 내용과 `created_at`을 갱신) | `memory_items` |
| `long_term` | 주제 무관 **원자 사실** | `memory_items` |
| `semantic` | **정본 = nodes/edges**; item은 그래프 파생 verbalization | nodes/edges + 선택 item |

**트리플:** 주어와 목적어가 같거나 한쪽이 비면 그 트리플만 건너뛴다. **제목**은 대화 안에서 겹치지 않게 ` (2)`를 붙인다.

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
bash deploy/scripts/smoke-memory-capture-retry.sh   # 로컬 PostgreSQL·PgBouncer·nats-server 필요
cargo test -p aura-memory --lib
```

---

## 관련 경로

- `services/memory/src/{capture,summarizer,persist,facts,topic_summaries,store,graph,embed}.rs`
- `deploy/sql/memory_topic_summaries.sql`
- `deploy/k8s/memory-capture/` · batch CronJobs (consolidate 제외)
