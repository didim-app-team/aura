# Agent 주입 계약 — 프롬프트 슬롯·토큰 예산 (M2)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #9 · **§6.3**.  
일정: [ROADMAP.md](../../ROADMAP.md) M2 (수치 고정) · M3 (`agent_invoke` 패킹 **구현**).  
전제: `aura.rpc.memory.recall` hybrid RRF ([`../services/memory/DESIGN.md`](../../services/memory/DESIGN.md)).

**이 문서 범위:** Agent가 recall 응답을 프롬프트에 넣는 **슬롯 분리·토큰 예산·금지 규칙**을 수치와 함께 고정.  
**Non-goals:** LLM Gateway 호출 · Object Store/`content_ref` 제품·GC · graph walk(M4) · tokenizer 제품 확정 · **온디맨드 memory tool**(유형 드릴·`item_id` 상세 — 턴 시작 inject와 별개; ARCHITECTURE §6.3 · ROADMAP 미결정).  
**패킹 구현:** M3 [`agent-invoke-mqt.md`](agent-invoke-mqt.md) · `services/agent-invoke` (`packRecallItems`, utf8/4 추정).

**갭:** inject = 요약 슬롯 패킹. Agent가 tool로 메모리를 더 깊게 보는 API는 아직 없다. 채울 때는 NATS recall/`memory.get`만 — 테넌트 MCP의 PG 직접 읽기 **금지**.

수치 출처: ARCHITECTURE §6.3 유형 예산 + recall 기본 `top_k=12` / short_term 슬롯 **4**. 운영 튜닝은 M3 부하 후 결정 로그 1행 + 이 문서·§6.3을 **같이** 고친다 — 여기서 새 숫자를 발명하지 않는다.

---

## 주입 소스 (정본)

| 규칙 | 내용 |
|------|------|
| 유일 소스 | **`aura.rpc.memory.recall` 응답 `items[]`만** 메모리 컨텍스트로 주입 |
| 순서 | 응답 배열 순서 유지(short_term 블록 앞 + hybrid RRF) |
| 추정기 | M2 계약 = `ceil(utf8_byte_length / 4)` ≈ tokens. M3는 제공자 tokenizer로 교체 가능(결정 로그) |

**금지 (원문 전량 덤프 · §1 #9)**

- `memory_items` / embeddings / audit에 Agent·`agent_invoke`가 **직접 SELECT**해 프롬프트에 붙이기
- `content_ref` Object Store 본문을 recall 우회해 프롬프트에 덤프
- 세션 전체 대화·capture candidates·NATS 이벤트 원문을 메모리 슬롯에 합치기
- 슬롯 예산을 초과한 항목을 다른 슬롯으로 **이월**(spill)하지 않음 — 버리면 됨

---

## 아이템 슬롯 (recall 정렬)

recall 기본과 동일. Agent는 이 상한을 넘긴 items를 추가로 요청·합성하지 않는다.

| 슬롯 | `memory_type` | 아이템 상한 (default) | 비고 |
|------|---------------|----------------------|------|
| short_term | `short_term` | **4** | 세션 활성 **topic 스냅샷** · HNSW 없음 · 최근순 · `min(4, top_k)` ([`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md)) |
| episodic | `episodic` | hybrid 잔여 중 타입별 분리 | topic **누적 서사** · RRF 점수순 |
| long_term+semantic | `long_term`, `semantic` | hybrid 잔여 중 타입별 분리 | 원자 사실 + 그래프 파생 verbalization/walk · RRF · 한 슬롯 합산 예산 |
| (전체) | — | `top_k` default **12** | short + hybrid ≤ 12 |

패킹 시 `items[]`를 `memory_type`으로 세 슬롯에 재분배한다. hybrid 혼합 순서는 보존하되 **토큰 절삭은 슬롯별**.

---

## 토큰 예산 (M2 고정 · 구현=M3)

한 턴 메모리 주입 **합계 상한**과 슬롯별 상한. 합 = 2048.

| 슬롯 | 토큰 상한 | 의미 |
|------|-----------|------|
| **합계** | **2048** | 시스템/유저/툴 프롬프트와 별도인 **메모리 블록만** |
| short_term | **512** | 세션 최근 · 우선 유지 |
| episodic | **768** | 사건·에피소드 |
| long_term+semantic | **768** | 장기 사실 + 의미 노드 요약 |

절삭 규칙:

1. 슬롯 내 앞에서부터(응답/RRF 순위) 누적 추정 토큰 ≤ 상한까지 포함.
2. 한 아이템이 슬롯 잔여보다 크면 **그 아이템만 truncate**(앞부분 유지) 후 슬롯 종료 — 다음 아이템으로 넘기지 않음.
3. 슬롯 합이 2048을 넘지 않게 이미 분해됨(512+768+768). 슬롯 미사용분은 **다른 슬롯에 재할당하지 않음**(M2 단순 계약).

---

## 프롬프트 골격 (M3 참고 · 비구속)

```
## Memory (recall)
### short_term
…
### episodic
…
### long_term+semantic
…
```

헤더·구분선 토큰도 해당 슬롯 예산에 포함한다.

## 시스템 프롬프트 조립 (구속 · Node `composeSystemPrompt` = Python `compose_system_prompt`)

순서: `cfg.system_prompt`(없으면 `You are an Aura agent.`) → `[Tools]` → `[Unavailable tools]` → `[Sources]` → `[Notes from other conversations]` → `[This conversation so far]` → `[Current time]`, 블록 사이 빈 줄. Gateway로는 **평문 문자열**로 보낸다(LangChain 텍스트 블록 배열은 이어 붙임 · `contentText`/`_content_text`).

| 블록 | 조건 | 내용 |
|------|------|------|
| `[Tools]` | 바인딩된 툴이 있을 때(`emit_a2ui` 제외) | 툴 이름(최대 30개, 넘으면 `… (+N)`) · 답하기 전에 **항상** 툴로 사용자 데이터를 조회·변경 · 툴이 다루는 대상에 `"no access"`·`"no permission"`이라고 **절대** 답하지 않음 · 실패하면 툴 오류를 그대로 전함 |
| `[Unavailable tools]` | 툴 목록을 못 받은 서버가 있을 때 | 서버 이름 · 지금은 쓸 수 없음 · 필요한 요청이면 사용자에게 그렇게 말함 · 결과를 지어내거나 했다고 말하지 않음 |
| `[Sources]` | 루트 턴에 출처 지원 도구가 바인딩됐을 때 | 문장 뒤 `[1]` 번호 · 이번 답변의 번호만 · 별도 참고문헌 목록과 지어낸 자료명·URL 금지 · 이전 답변의 자료는 다시 조회. 도구 결과 끝의 번호표와 이력 처리는 [`chat-answer-sources.md`](chat-answer-sources.md) |
| `[Notes from other conversations]` | 다른 세션의 recall이 있을 때 | 사용자의 다른 예전 대화 메모이며 낡거나 틀릴 수 있고 **현재 대화보다 덜 중요** · 오래가는 사용자 사실·선호에**만** 씀 · **현재 대화와 다르면 현재 대화를 따름** · "저 파일"·"그거" 같은 지시어는 현재 대화를 가리킴 · 사용자가 묻지 않으면 메모의 주제를 꺼내지 않음 · **지금 할 수 있는 일은 연결된 툴이 정하고 메모가 정하지 않음** → 그 뒤에 메모 |
| `[This conversation so far]` | 이번 세션의 recall이 있고 **대화 이력(`messages`)이 없을 때** | 현재 대화의 앞선 턴 요약 · 사용자가 지금 말하는 맥락 → 그 뒤에 요약. 이력이 오면 같은 턴이 이미 messages에 있으므로 넣지 않는다 |
| `[Current time]` | 항상(핸들러가 턴마다 값을 준다) | `2026-12-24 (Thursday) 15:42, Asia/Seoul (UTC+09:00)` + 날짜표(`다음 주 화요일: 2026-12-29` · 한 줄에 하나 · 33줄) · 오늘·내일·이번 주는 이 값으로 찾음 · 툴에 주는 시각은 `Z`가 아니라 이 UTC 오프셋으로 · 날짜를 추측하지 않음 |

**나누는 규칙** (Node `splitMemory` = Python `split_memory`): recall 항목의 `session_id`가 현재 세션이면 이번 대화, 아니면 다른 대화. `session_id`가 없는 `short_term`은 recall이 세션 범위로만 주므로 이번 대화로 본다. 메모리 전체 텍스트(`memoryText`)는 그대로 두어 `memory.injected` 증거 프레임에 쓴다.

**왜 나누나:** 예전에는 이번 세션 기억과 다른 세션 기억을 한 덩어리로 "예전 대화 메모"에 넣었다. 그래서 "저 파일의 주요 내용은?"처럼 현재 대화를 가리키는 질문에 다른 세션의 '콩쥐팥쥐' 파일을 같은 무게의 후보로 꺼냈다(빌더 테스트 창 · 2026-12-17). 랩 실측(gemma-4-12b · 그 빌더 에이전트의 실제 지시문 · temperature 1 · 실제 recall 항목 · 이력 없음 · LLM Gateway 캐시를 피하려고 실행마다 테넌트를 바꿈 · 8회): 한 덩어리 문구는 4/8에서 '콩쥐팥쥐'를 같이 꺼냈고, 나눈 문구는 0/8이었다. 이력을 보내면 두 문구 모두 0/8이다. 위 「접근 권한 없음」 조건도 나눈 문구로 다시 재서 8/8 툴 호출(temperature 기본·1 모두)이었다. 빌더가 대화 이력을 안 보낸 것이 주원인이었고([`chat-ui.md`](chat-ui.md) «대화 이력»), 이 분리는 이력이 없거나 짧을 때의 보강이다.

문구는 랩 실측으로 고정했다(gemma-4-12b · "접근 권한 없음" 메모 주입 · 4회씩): 약한 문구("Use them…", "They never limit…")는 0/4, 위 문구는 4/4 툴 호출. 바꿀 때는 같은 조건으로 다시 잰다.

**왜:** 실패한 턴의 "에이전트는 접근 권한이 없다"가 기억으로 남아 다음 턴에 주입되면, 툴이 붙어 있어도 모델이 그 기억을 따르고 툴을 부르지 않는다(노션 커넥터 에이전트 실측). 캡처 쪽 차단은 [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md) "에이전트 자기 진술 제외".

### 현재 시각

Node `turn-time.js` = Python `turn_time.py` · 공용 케이스 `services/agent-invoke/testdata/turn_time.json`.

- **시각은 서버 시계**, 핸들러가 턴 시작에 한 번 정한다. 서브에이전트도 같은 값을 받는다.
- **시간대는 클라이언트**가 `forwardedProps.timezone`(IANA 이름)으로 보낸다. 시스템 프롬프트에 들어가는 외부 입력이므로 이름 형식이 맞고 실제로 있는 시간대일 때만 쓴다. 없거나 틀리면 `AURA_DEFAULT_TIMEZONE`(Environment의 env) → `Asia/Seoul`.
- **맨 끝에 두는 이유:** 분마다 바뀌므로 앞에 두면 공급자의 프롬프트 앞부분 재사용이 매번 깨진다.
- **날짜표를 넣는 이유:** 모델이 요일을 세다가 자주 하루씩 틀린다. 그래서 어제~글피와 지난주~다다음 주(월요일 시작)의 날짜를 미리 계산해 준다. **주는 먼 것부터**(다다음 주 → 다음 주 → 이번 주 → 지난주) 쓴다. 약 560토큰(블록 전체 약 630)이고 메모리 예산 2048과 별도다.
- **번들**(`runTurn`)은 이 조립을 거치지 않는다. `ctx.now`(ISO 8601 UTC)·`ctx.timezone`을 받아 직접 쓴다. 외부 A2A 에이전트에는 보내지 않는다.
- **실측**(2026-12-24 · gemma-4-12b · vLLM 직접 호출 · temperature 1 · 각 8회): 오늘 날짜·요일, 지금 시각, 이번 주 일요일은 블록 없음 0/8 → 있음 8/8. "내일 일정"의 툴 인자는 블록이 없으면 2025년 날짜였고, 있으면 8/8 맞는 날짜였다. 오프셋 문구가 없을 때는 `Z`를 붙여 9시간 어긋난 범위가 나왔고, 넣은 뒤 8/8 `+09:00`. "접근 권한 없음" 메모 조건의 툴 호출은 있음·없음 모두 8/8, "안녕"에 시각을 꺼낸 답은 0/8.
- **날짜표 실측**(2026-12-24 · 같은 모델 · LLM Gateway 경유 · 기본 temperature · 캘린더 툴 인자의 날짜): 형태를 고를 때 쓴 질문 A와, 고른 뒤 기준일·말투를 바꾼 질문 B로 쟀다. 주를 날짜 순서로 썼을 때 A 80/81 · B 132/132. 표가 없으면 A 38/81 · B 47/88. 비교한 형태: 한 주를 한 줄에 쓴 영어 표 A 44~50/54, 한 줄에 하나씩 쓴 영어 표(지난주·글피 포함) A 76/81 · B 87/88. 지난주 줄을 빼면 "지난주 화요일"에 이번 주 날짜를 골랐다. 날짜와 관계없는 질문(인사·코딩·상식)과 날씨·노션·메일 툴 선택은 표가 있어도 모두 6/6, 영어 질문에는 영어로 답했다. 문구나 형태를 바꿀 때는 A·B와 아래 C를 다시 잰다.
- **주 순서 실측**(2026-12-24 · 같은 조건 · 영어 지시문 + 검색·날씨 도구, 글로 답하는 질문 포함): 날짜 순서로 쓰면 영어 지시문에서 12-24의 "다음 주 화요일"을 다다음 주로 답하는 일이 잦았다. 어려운 조건 C(기준일 2026-12-24·2027-12-30 · 글과 툴 인자)에서 67/80. 먼 주부터 쓰면 160/160이고, 다른 기준일 5개·지시문 4종은 240/240, A 80/81 · B 131/132다. "다다음 주"를 "2주 뒤"로 바꾸면 64/80, 별칭·영어 병기는 67~73/80으로, 이름이 아니라 순서가 원인이었다. "다음 주"만 맨 뒤로 옮기면 C는 80/80이지만 주 전체 조회 88/100으로 나아지지 않았다(먼 주부터 95/100 · 날짜 순서 88/100). 주 전체 조회의 끝 날짜는 아직 가끔 틀린다.

---

## V2.3 매핑

ROADMAP M2 V2.3: *Agent 주입 슬롯·토큰 예산* → 이 문서 + ARCHITECTURE §6.3 수치.  
패킹 본구현=`services/agent-invoke` (`packRecallItems`) · 게이트 `check-agent-invoke.sh`.

---

## 관련 링크

- §1 #9 · §6.3 · recall DESIGN
- ROADMAP 결정 로그 (Agent 주입 계약 M2 고정)
- 정적 게이트: `bash deploy/scripts/check-agent-inject-contract.sh`
- lab live inject: [`memory-inject-e2e.md`](memory-inject-e2e.md) · `smoke-memory-inject-e2e.sh` · 스위트 [`lab-e2e-suite.md`](lab-e2e-suite.md)
