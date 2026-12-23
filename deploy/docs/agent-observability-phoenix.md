# Agent 관측 · 평가 · 개선 (Phoenix + DeepEval)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.2 · §9.9.  
일정: [ROADMAP.md](../../ROADMAP.md) «Agent 관측 (Phoenix + DeepEval)».  
속성 정책 라이브러리: [`../../services/otel/DESIGN.md`](../../services/otel/DESIGN.md) · [`../../crates/aura-otel/`](../../crates/aura-otel/) · 기존 allowlist 문서 [`otel-function-nats-pg.md`](otel-function-nats-pg.md).

**이 문서 범위:** 에이전트 실행 트레이스를 **Arize Phoenix**(self-hosted)로 상시 관제하고, **DeepEval**로 회귀·궤적을 검증하며, 실패 트레이스를 골든셋으로 승격하는 루프. Opik 후보(2026-11-27)를 대체한다.

**Non-goals:** Phoenix 서버·SDK 포크 · OTel Collector · 관측 트래픽의 NATS 경유 · 무손실 감사(감사 정본은 `aura.events.*`·`control_audit`) · ClickHouse 계열(Langfuse/Opik) · 테넌트에게 Phoenix UI 노출 · CI에서 LLM Judge 실행(1차는 개발자 PC).

---

## 1. 결정 요약

| 항목 | 결정 |
|------|------|
| 관측 백엔드 | Arize Phoenix (버전 핀 · 무수정) · 단일 Pod `Recreate` |
| 전송 | 각 컴포넌트 → Phoenix **OTLP/HTTP `/v1/traces` 직접**. Collector 없음 |
| 실행·관측 평면 분리 | NATS에는 W3C `traceparent`만 헤더로 싣는다. 스팬은 NATS를 타지 않는다 |
| 저장 | `aura-pg` 안 **스키마 `phoenix`** (`PHOENIX_SQL_DATABASE_SCHEMA`) |
| 보존 | **5일** (`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=5` + Default 정책 스케줄을 매일로 조정) |
| 백업 | 대상 아님. 단 CNPG 물리 백업(WAL)은 스키마 단위 제외가 불가능하므로 **5일치 WAL이 Barman에 섞이는 것을 감수**한다. 복구 후 `phoenix` 스키마는 비워도 된다 |
| 테넌트 매핑 | Phoenix project = `tenant_id`. 내보내기 헤더 `x-project-name: <tenant_id>` (HTTP만 지원 · gRPC 금지) |
| 접근 | **플랫폼 ops 전용**. admin-ui nginx·cloudflared·Chat 경로에 노출하지 않는다 |
| 원문(프롬프트·응답) | **테넌트 opt-in일 때만** 기록. 평가·골든셋을 위한 예외 |
| LLM 엔진 | vLLM · SGLang · ollama 허용. 엔진 스냅샷을 스팬에 싣는다(CLEAR 분석 준비) |
| 평가 | DeepEval — **개발자 PC(`.venv`) 먼저**. CI·야간 배치는 후속 |
| 계측 라이브러리 | 표준 OpenTelemetry SDK + OTLP/HTTP exporter. Phoenix 전용 클라이언트는 계측에 쓰지 않는다(REST 클라이언트는 골든셋 추출 스크립트만) |

---

## 2. 계측 경로

```
Gateway ──traceparent(NATS hdr)──► task-bridge ──HTTP hdr──► agent_invoke ──NATS hdr──► rpc-bridge ──► mcp_invoke
   │                                                            │
   │                                                            └──HTTP hdr──► LLM Gateway ──► vLLM/SGLang/ollama
   └────────────── 각자 OTLP/HTTP (tenant별 배치 · x-project-name) ──────────────► Phoenix ──► aura-pg(schema phoenix)
```

- **트레이스 통합 기준은 `traceparent`다.** 스팬 속성 이름(`aura.*`)은 검색·필터용이고, 워터폴 트리는 OTLP의 `trace_id`·`parent_span_id`로 묶인다.
- Phoenix는 트레이스를 **처음 도착한 스팬의 project**에 고정한다. 한 런의 모든 스팬이 같은 `tenant_id` 헤더로 나가야 트레이스가 쪼개지지 않는다.
- 내보내기는 **비동기 배치 + 상한 큐**. 큐가 차거나 Phoenix·PG가 점검 중이면 **스팬을 드롭**하고 요청 경로를 막지 않는다(드롭 카운터만 남긴다).
- 브리지는 중계만 한다 — `traceparent` 전파가 필수, 스팬 생성은 선택(중계 지연 1개).
- LLM 호출 스팬은 **LLM Gateway가 단일 계측점**이다. `agent_invoke`의 프레임워크 자동 계측이 LLM 스팬을 중복 생성하지 않게 한다.

## 3. 스팬 속성 (허용 목록)

정책 SoR는 `services/otel`(Node) · `crates/aura-otel`(Rust) · `services/otel/python`(Python) 3종이며, 공용 fixture [`services/otel/testdata/attr-policy.json`](../../services/otel/testdata/attr-policy.json)로 패리티를 검증한다.

| 분류 | 키 |
|------|-----|
| 필수 상관 | `aura.tenant_id` · `aura.session_id` · `aura.run_id` |
| 공통 | `session.id`(=`aura.session_id`, Phoenix 세션 뷰) · `openinference.span.kind` · `aura.agent.name` · `aura.agent.version` · `aura.policy.result` · `aura.error.code` · `error.type` |
| 기존 | `faas.name` · `aura.function.name` · `aura.rpc.subject` · `messaging.*`(3) · `db.system.name` · `db.operation.name` · `db.query.summary` · `db.query.text` · `server.address` · `server.port` |
| MCP/DB 요약 | `aura.mcp.server` · `aura.mcp.version` · `aura.mcp.tool` · `db.response.returned_rows` |
| LLM | `llm.model_name` · `llm.provider` · `llm.token_count.prompt` · `llm.token_count.completion` · `llm.token_count.total` · `llm.ttft_ms` · `llm.tpot_ms` · `aura.llm.route` · `aura.llm.fallback_used` · `aura.llm.cache_hit` |
| 엔진 스냅샷 | `llm.engine.kind` · `llm.engine.kv_cache_usage_ratio` · `llm.engine.queue_waiting` |
| 원문 (opt-in만) | `input.value` · `output.value` · `input.mime_type` · `output.mime_type` · 접두사 `llm.input_messages.` · `llm.output_messages.` |

규칙:

1. 값은 스칼라만. 객체·배열·null은 버린다.
2. 원문 키는 `capture_content=false`면 **조용히 버린다**(호출자는 항상 넘겨도 된다). `true`면 시크릿 패턴(`postgres://…` · `Bearer …` · `sk-…`)을 `***`로 **가리고** 8192자로 자른다.
3. 원문이 아닌 값에 시크릿 패턴이 남아 있으면 스팬 속성 전체를 거부한다(`plaintext_secret_in_attributes`).
4. 엄격 검사(`assert`) 순서: 비허용 키 → 필수 상관 누락 → 시크릿 잔존. 세 언어 동일.
5. 바인드 파라미터·DSN·`secrets` 계열 키는 허용 목록에 없다.

### 3.1 엔진 스냅샷

LLM Gateway가 provider별 엔진 `/metrics`를 **백그라운드로 주기 수집(기본 1s)**해 최신값만 들고 있다가, 응답 완료 시 스팬에 1개 싣는다. 요청 경로에서 `/metrics`를 호출하지 않는다.

| `llm.engine.kind` | `kv_cache_usage_ratio` | `queue_waiting` |
|------|------|------|
| `vllm` | `vllm:kv_cache_usage_perc` | `vllm:num_requests_waiting` |
| `sglang` (`--enable-metrics`) | `sglang:token_usage` | `sglang:num_queue_reqs` |
| `ollama` | (생략) | (생략) — 기본 `/metrics` 없음 |

엔진 전역 추이·경보(KV 90% 포화 등)는 스팬이 아니라 메트릭 수집기 몫이다(별도 트랙).

### 3.2 TTFT · TPOT

LLM Gateway 스트리밍 경로에서 직접 측정한다. `llm.ttft_ms` = 요청 송신 → 첫 content 조각. `llm.tpot_ms` = (마지막 조각 − 첫 조각) / (completion 토큰 − 1). 비스트림 응답은 `ttft_ms`만 전체 지연으로 두고 `tpot_ms`는 생략한다.

## 4. 테넌트 opt-in · 접근

- opt-in SoR는 `svc-control`(테넌트 설정). 런타임은 resolve 결과로 `capture_content`를 받고, LLM Gateway는 동일 값을 요청 헤더로 받는다. DDL·필드 이름은 3단계 착수 시 확정한다.
- opt-in 테넌트의 트레이스만 골든셋 추출 대상이다.
- Phoenix는 `PHOENIX_ENABLE_AUTH=true` + ops 계정만. Service는 ClusterIP, 접근은 port-forward 또는 ops 전용 경로.

## 5. Phoenix 배포 메모

- `PHOENIX_SQL_DATABASE_URL`(aura-pg) · `PHOENIX_SQL_DATABASE_SCHEMA=phoenix` · `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=5`(최초 기동 시만 읽힘 · 이후 변경은 UI/API).
- Default 보존 정책 스케줄 기본값은 매주 일요일이다. 5일 보존을 지키려면 매일(`0 18 * * *` UTC 등)로 바꾼다.
- **연결 경로(미결):** 앱 경로는 Pooler(transaction)만 허용하지만 Phoenix(SQLAlchemy+asyncpg)는 prepared statement를 쓴다. `phoenix` 스키마는 RLS·`app.tenant_id` 경로가 아니므로, 실측에서 transaction Pooler가 실패하면 **Phoenix 전용 session Pooler**를 둔다.

## 6. DeepEval (개발자 PC 먼저)

- `.venv`에서 `deepeval test run`. Judge LLM 호출도 LLM Gateway를 경유한다(budget·라우팅 적용).
- 결정론 단언(스키마·도구 순서·인자·지연·토큰 상한)을 먼저, LLM Judge(근거성·루브릭·pass^k)는 뒤에.
- 셋 분리: **Capability**(신규 기능) · **Regression**(장애 승격 고정 케이스).
- 골든셋 승격: Phoenix REST로 opt-in 테넌트의 실패·👎(`control_chat_feedback`, `run_id`로 연결) 트레이스를 추출 → DeepEval 픽스처 변환.

## 7. 단계

| # | 단계 | 검증 |
|---|------|------|
| 1 | **속성 정책 라이브러리** — Node·Rust·Python 허용 목록 확장 · 원문 opt-in redact/절삭 · 검사 순서 통일 · 공용 fixture · Node 마스킹 자체 포함 | 3언어 fixture 테스트 PASS · `check-otel-function-nats-pg.sh` PASS |
| 2 | **`traceparent` 전파** — NATS 헤더(Gateway→브리지→`agent_invoke`→`mcp_invoke`) · LLM Gateway HTTP 헤더(+`X-Aura-Session-Id`/`X-Aura-Run-Id`) | 왕복 보존 테스트 |
| 3 | **exporter 래퍼 + LLM Gateway 스팬** — tenant별 OTLP/HTTP 배치·드롭 · TTFT/TPOT · 엔진 스냅샷 · opt-in 헤더 | 가짜 exporter 테스트 · 드롭 테스트 |
| 4 | **`agent_invoke`/`mcp_invoke` 스팬** — agent·tool 스팬(Node·Python) · LLM 중복 금지 | 단위 + 랩 트레이스 1개 끝까지 |
| 5 | **Phoenix 매니페스트** — `deploy/k8s/phoenix/` · 스키마·보존·인증 · 연결 경로 실측 | 랩 스모크 |
| 6 | **DeepEval 개발자 PC 스위트 + 골든셋 추출 스크립트** | 로컬 PASS |
