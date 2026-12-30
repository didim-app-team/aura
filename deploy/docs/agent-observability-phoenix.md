# Agent 관측 · 평가 · 개선 (Phoenix + DeepEval)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.2 · §9.9.  
일정: [ROADMAP.md](../../ROADMAP.md) «Agent 관측 (Phoenix + DeepEval)».  
속성 정책 라이브러리: [`../../services/otel/DESIGN.md`](../../services/otel/DESIGN.md) · [`../../crates/aura-otel/`](../../crates/aura-otel/) · 기존 allowlist 문서 [`otel-function-nats-pg.md`](otel-function-nats-pg.md).

**이 문서 범위:** 에이전트 실행 트레이스를 **Rust OTLP 인젝터**(`aura-otlp-ingester`)가 받아 **Arize Phoenix**(self-hosted) 스키마에 적재하고, Phoenix는 조회할 때만 띄워 관제하며, **DeepEval** Job으로 Phoenix 실험을 돌린다. Opik 후보(2026-11-27)를 대체한다. 대상 환경은 내부 NPU/K3s 클러스터다.

**왜 인젝터인가 (2026-12-23 개정):** Phoenix(Python)는 받은 스팬을 프로세스 메모리 큐에 쌓았다가 PG에 넣는다. PG가 느리면 큐가 커져 OOM이 나고, 상한(`PHOENIX_MAX_SPANS_QUEUE_SIZE` 기본 20,000)이 스팬당 약 50KiB로 **약 1GiB**다([phoenix#9461](https://github.com/Arize-ai/phoenix/issues/9461) · [#9512](https://github.com/Arize-ai/phoenix/issues/9512)). 수집을 Rust 데몬으로 떼어 메모리 상한을 고정하고, Phoenix는 상시 가동하지 않는다.

**Non-goals:** Phoenix 서버·SDK 포크 · OTel Collector · 관측 스팬의 JetStream 적재 · Phoenix 내장 보존 삭제 스케줄 · 무손실 감사(감사 정본은 `aura.events.*`·`control_audit`) · ClickHouse 계열(Langfuse/Opik) · 테넌트에게 Phoenix UI 노출 · 개발자 PC DeepEval 스위트 · 인젝터의 `span_costs` 계산(과금 정본은 LLM Gateway · Phoenix 비용 컬럼은 비어 있음) · OTLP HTTP/gRPC 직접 수신·메트릭·로그 수신.

---

## 1. 결정 요약

| 항목 | 결정 |
|------|------|
| 수집 | **`aura-otlp-ingester`** (Rust · ns `aura` Deployment) — NATS Core `aura.otel.traces` queue-group 구독 → 메모리 버퍼 → `phoenix` 스키마 SQLx 벌크 INSERT (§5) |
| 관측 UI | Arize Phoenix (버전 핀 · 무수정) · **스팬 비수신 · 기본 `replicas=1`**(메모리가 급하면 0으로 내려도 **트레이스 수집**에는 영향 없음) · 데이터셋·실험·평가 점수 쓰기는 Phoenix 실험 API · **Phoenix 내장 보존 삭제 비활성**(`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`) (§6) |
| 전송 | 각 컴포넌트 → NATS Core **`aura.otel.traces`** 발행(protobuf 배치 ≤512 KiB · JetStream 금지) → 인젝터. Collector 없음 · Phoenix에는 보내지 않는다 |
| 실행·관측 채널 분리 | 실행 메시지(`aura.tasks.*`·`aura.rpc.*`·내부 HTTP)에는 W3C `traceparent` 헤더만 전파하고, 스팬 본문은 별도 Core 채널 `aura.otel.traces`로만 보낸다 |
| 저장 | `aura-pg` 안 **스키마 `phoenix`** (`PHOENIX_SQL_DATABASE_SCHEMA` · Pooler 경유) · 테이블 정의 정본은 핀한 Phoenix 버전의 SQLAlchemy 모델·마이그레이션 |
| 보존 | **트레이스 5일** — Phoenix에서는 보존 삭제가 돌지 않게 끄고(`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`), **인젝터만 매시간 삭제** (§5.4). 데이터셋·실험·평가 결과는 자동 삭제하지 않고, 필요하면 ops가 Phoenix에서 지운다. 개인정보 파기와의 관계는 [`compliance-erase.md`](compliance-erase.md) «확인하지 않는 범위» |
| 백업 | 대상 아님. 단 CNPG 물리 백업(WAL)은 스키마 단위 제외가 불가능하므로 **5일치 WAL이 Barman에 섞이는 것을 감수**한다. 복구 후 `phoenix` 스키마는 비워도 된다 |
| 테넌트 매핑 | Phoenix project = `tenant_id`. NATS 메시지 헤더 `x-project-name: <tenant_id>` |
| 접근 | **플랫폼 ops 전용**. admin-ui nginx·cloudflared·Chat 경로에 노출하지 않는다 |
| 원문(프롬프트·응답) | **테넌트 opt-in일 때만** 기록. 평가 트레이스도 같은 규칙 |
| LLM 엔진 | vLLM · SGLang · ollama 허용. 엔진 스냅샷을 스팬에 싣는다(CLEAR 분석 준비) |
| 평가 | DeepEval — ns **`aura` Job**. Admin **Evaluations** 탭에서 시작. Phoenix 실험 기능의 확장: 에이전트 트레이스는 기존 수집 경로, DeepEval 지표는 실험 annotation. 개발자 PC 스위트는 폐기(2026-12-26) |
| 계측 라이브러리 | **의존성 없는 Aura tracer + NATS Core exporter** — Node `services/otel/trace.js` · Python `services/otel/python/aura_otel_trace.py` · Rust `crates/aura-otel` `trace`(`opentelemetry-proto`+`prost`). 표준 OTLP `ExportTraceServiceRequest` protobuf를 직접 만들며 세 언어가 공용 fixture(`services/otel/testdata/otlp-spans.bin`)와 **같은 바이트**를 낸다. 표준 OTel SDK를 쓰지 않은 이유: Function 아카이브·테넌트 허용 패키지(`scaffolds/ALLOWED_PACKAGES.md`)·번들 정적 분석 규칙을 건드리지 않기 위해서다(2026-12-23). Phoenix 전용 클라이언트는 계측에 쓰지 않는다(실험 SDK는 DeepEval Job만) |

---

## 2. 계측 경로

```
Gateway ──traceparent(NATS hdr)──► task-bridge ──HTTP hdr──► agent_invoke ──NATS hdr──► rpc-bridge ──► mcp_invoke
   │                                                            │
   │                                                            └──HTTP hdr──► LLM Gateway ──► vLLM/SGLang/ollama
   └──── 각자 NATS Core pub `aura.otel.traces` (hdr: x-project-name · protobuf 배치) ────► aura-otlp-ingester
                                                                                                   │ 벌크 INSERT(SQLx)
                                                                                                   ▼
                                                     Phoenix (기본 1대 · 스팬 비수신 · 실험 API 쓰기 · 보존삭제 OFF) ──► aura-pg(schema phoenix)
```

- **트레이스 통합 기준은 `traceparent`다.** 스팬 속성 이름(`aura.*`)은 검색·필터용이고, 워터폴 트리는 OTLP의 `trace_id`·`parent_span_id`로 묶인다.
- Phoenix는 트레이스를 **처음 도착한 스팬의 project**에 고정한다. 한 런의 모든 스팬이 같은 `x-project-name: <tenant_id>` NATS 헤더로 나가야 트레이스가 쪼개지지 않는다.
- 내보내기는 **비동기 배치 + 상한 큐** 후 NATS Core publish(fire-and-forget · JetStream 금지)다. 송신 배치는 NATS `max_payload`(기본 1 MiB) 이내인 **64스팬·512 KiB 이하**로 자른다. 송신 큐가 차거나 인젝터·PG가 점검 중이면 **스팬을 드롭**하고 요청 경로를 막지 않는다(드롭 카운터만 남긴다).
- `default` 네임스페이스 Function 파드는 기존 NATS 4222 허용 규칙을 그대로 쓰며 별도 인젝터 Egress 포트를 열지 않는다. `llm-gateway`는 `crates/aura-nats` 발행 연결을 추가한다.
- 브리지는 중계만 한다 — NATS 헤더 `traceparent`(형식이 맞을 때만)를 Fission/Service HTTP 헤더로 옮기고 스팬은 만들지 않는다. 같은 값을 `x-aura-traceparent`에도 싣고, Function은 이 헤더를 먼저 읽는다 — Fission Router(`OTEL_PROPAGATORS=tracecontext`)가 `traceparent`를 내보내지 않는 자기 스팬 id로 바꿔 넣어 부모가 끊기기 때문이다(랩 실측).
- LLM 호출 스팬은 **LLM Gateway가 단일 계측점**이다. `agent_invoke`의 프레임워크 자동 계측이 LLM 스팬을 중복 생성하지 않게 한다.

### 2.1 스팬 트리 (구현)

| 스팬 | 만드는 곳 | 부모 | `openinference.span.kind` | 끝나는 때 |
|------|----------|------|------|------|
| `agent.run` | Gateway (`services/gateway/src/run_trace.rs`) | 호출자 HTTP `traceparent`(형식이 맞을 때) · 없으면 새 트레이스 | `CHAIN` | `aura.events.agent.invoke.done`/`.error` 수신 — 큐 대기·콜드 스타트 포함. 모든 Gateway 레플리카가 이벤트를 받고 스팬을 가진 레플리카만 보낸다. 미종료 스팬은 최대 4096개·1시간 뒤 정리 |
| `agent.invoke` | `agent_invoke` (Node·Python) | `agent.run` | `AGENT` | 호출 끝(성공·오류) — 끝날 때 송신 큐 flush |
| `tool <name>` | `agent_invoke` MCP 호출마다 | `agent.invoke` | `TOOL` | 응답 수신. 이 스팬의 `traceparent`를 `aura.rpc.mcp.tool` NATS 헤더로 보낸다 |
| `mcp.invoke` | `mcp_invoke` (Node·Python · RPC·async 공용) | `tool <name>` | `CHAIN` | 도구 실행 끝 |
| `llm.chat_completions` | LLM Gateway | `agent.invoke`(요청 헤더 `traceparent`) | `LLM` | 응답 완료(스트림은 마지막 조각) |

- `agent_invoke`는 턴의 LLM Gateway 요청에 `traceparent`(=`agent.invoke`) · `X-Aura-Session-Id` · `X-Aura-Run-Id` 헤더를 붙인다(`services/llm-gateway/clients/client.js`·`client.py`). 하위 에이전트 턴도 같은 값을 쓴다.
- tracer는 Function 파드당 하나이고 기존 NATS 연결로 보낸다. 번들 코드에는 tracer를 넘기지 않는다(`traceparent` 문자열만 턴 ctx에 있다).
- tracer 파일(`trace.js`·`attributes.js`·`mask.js` / `aura_otel.py`·`aura_otel_trace.py`)은 agent·mcp 아카이브 빌드 스크립트가 복사한다. 파일이 없으면 스팬 없이 `traceparent`만 넘긴다.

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

- opt-in SoR = `tenant_meta.capture_content`(`BOOLEAN NOT NULL DEFAULT false` · `control_meta.sql`). 켜고 끄기 = Admin `PATCH /v1/tenants/:id` `{ "capture_content": true|false }`(ops · `control_audit` `tenant.capture_content`) · 목록 `GET /v1/tenants`에 함께 표시 · Admin UI Tenant 화면 토글(이름 있는 테넌트만).
- `aura.rpc.control.resolve`(`kind=agent`)의 done 응답에 호출자 테넌트 값 `capture_content`(bool)를 싣는다. 행이 없거나 읽기에 실패하면 `false`(원문을 실수로 남기지 않는 쪽).
- `agent_invoke`(Node·Python)는 이 값이 `true`일 때만 LLM Gateway 요청에 `x-aura-capture-content: true`를 붙인다(하위 에이전트 포함). 런타임 스팬(agent·tool·mcp)에는 원문을 싣지 않는다.
- memory 요약·임베딩 호출(`memory_capture`·배치)은 이 opt-in 대상이 아니다 — 헤더를 보내지 않으므로 해당 LLM 스팬에는 원문이 남지 않는다(메모리 저장 자체와는 무관 · 세션 전체 대화를 요약하므로 에이전트 한 턴보다 민감). 필요해지면 memory가 `tenant_meta.capture_content`를 읽어 헤더를 붙이는 별도 결정으로 다룬다.
- Phoenix는 `PHOENIX_ENABLE_AUTH=true` + ops 계정만. Service는 ClusterIP, 접근은 port-forward 또는 ops 전용 경로.
- 인젝터는 수신용 HTTP Service를 열지 않고 NATS Core만 구독한다(NATS 클라이언트 mTLS는 `deploy/k8s/nats-client-tls/` 컴포넌트 공용).

## 5. OTLP 인젝터 (`aura-otlp-ingester`)

### 5.1 수신 (NATS Core)

- `aura.otel.traces`를 queue group(`aura-otlp-ingester`)으로 구독한다. **JetStream 스트림을 만들지 않는다.** NATS 연결·mTLS는 `crates/aura-nats`를 쓴다.
- 페이로드 디코드는 `opentelemetry-proto`(features `gen-tonic-messages`·`trace`)의 `ExportTraceServiceRequest` + `prost`다. `opentelemetry`·`opentelemetry-otlp`는 **보내는 쪽 SDK**라 수신에는 쓰지 않는다.
- NATS 헤더 `x-project-name` = `tenant_id`. 없거나 형식이 틀리거나 protobuf 디코드에 실패하면 드롭하고 카운터만 올린다.
- 스팬 속성은 받은 그대로 저장한다. 허용 목록·마스킹 검사는 보내는 쪽(§3)의 책임이며 인젝터는 다시 걸러내지 않는다.

### 5.2 버퍼링

- 구독 루프 → **상한 있는 Tokio `mpsc`** → 단일 writer 태스크. 구독 루프는 `try_send`만 하고, 채널이 차면 배치를 **즉시 드롭**(드롭 카운터 증가)해 NATS 수신 루프가 막히지 않게 한다.
- writer는 **더블 버퍼**: 채우는 버퍼와 적재 중인 버퍼 두 개를 번갈아 쓴다. 스팬 수 또는 시간(예: 1,000개 / 1초) 중 먼저 닿는 쪽에서 교체한다. 메모리는 `채널 상한 + 버퍼 2개`로 고정된다.
- PG 실패 시 배치는 짧게 재시도한 뒤 **버린다**(드롭 카운터). 디스크 스풀은 두지 않는다(무손실 감사가 아님).

### 5.3 적재 (SQLx → PG)

- 런타임 `sqlx::query` + `PgPool`(`aura-pg` Pooler 경유)로 배치당 **한 트랜잭션**에 저장한다(다른 Aura Rust 서비스와 동일하게 `.sqlx` 오프라인 메타데이터 파일은 두지 않는다). 행 묶음은 `UNNEST` 배열 바인드로 한 문장씩 넣는다.
- 순서: `projects`(project name upsert) → `project_sessions`(`session.id`가 있을 때) → `traces`(upsert · 시작·종료 시각 확장) → `spans`(`span_id` 충돌 무시).
- Phoenix가 적재 때 계산하는 값을 **같은 규칙으로** 채운다. 핀한 Phoenix 버전의 `insert_span`을 기준으로 한다.
  - `llm_token_count_prompt`/`completion`은 `span_kind='LLM'`일 때만(그 외 NULL · [phoenix#13433](https://github.com/Arize-ai/phoenix/commit/5d4f34f540a78acf70664899caf018393bc8cc81)).
  - `cumulative_error_count`·`cumulative_llm_token_count_*`는 자식→조상 누적. 부모보다 자식이 먼저 와도 맞도록 Phoenix와 같은 방식(삽입 시 기존 자식 합산 + 조상 갱신)을 따른다.

### 5.4 보존 삭제

- 인젝터만 매시간(`AURA_OTLP_RETENTION_SECS`=3600) `start_time`이 5일 지난 `traces`를 삭제한다(스키마 리비전이 맞을 때만)(하위 `spans` 등은 FK `ON DELETE CASCADE`). 한 번에 많이 지우지 않도록 묶음 단위로 반복한다.
- 빈 `project_sessions` 정리도 같은 작업에서 한다. Phoenix 쪽 보존 삭제는 아예 돌지 않게 끈다(§6).
- `compliance.erase`는 트레이스와 데이터셋·실험·평가 결과를 지우지 않는다. 방침은 [`compliance-erase.md`](compliance-erase.md) «확인하지 않는 범위»의 `logs`.

### 5.5 스키마 정합성

- 인젝터는 기동 시(및 주기적으로) `phoenix.alembic_version`을 읽어 **빌드에 핀한 리비전과 다르면 적재하지 않고 수신 배치를 드롭**한다(경보 로그). 스키마가 다른 채로 잘못된 행을 쓰는 것보다 드롭이 낫다.
- Phoenix 버전 올리기 순서: 새 버전 Phoenix를 한 번 띄워 마이그레이션 → 인젝터의 SQL·누적 규칙·핀 리비전을 같은 PR에서 갱신 → 인젝터 배포. Phoenix의 SQLAlchemy 모델이나 마이그레이션이 바뀌는 업그레이드는 인젝터 변경 없이 배포하지 않는다.
- 인젝터 테스트에는 핀한 Phoenix 버전으로 적재한 결과와 인젝터 적재 결과를 비교하는 픽스처를 둔다(누적 컬럼 포함).

## 6. Phoenix 배포 메모

- 스팬 비수신 운용: Phoenix는 트레이스를 받지 않으며 기본 `replicas=1`. 메모리를 아끼려면 `kubectl scale --replicas=0`으로 내려도 되고(트레이스 수집은 인젝터가 하므로 영향 없음) 다시 1로 올리면 된다. 데이터셋·실험 조회·기록과 DeepEval 실험 Job은 Phoenix가 떠 있어야 한다.
- 실험 쓰기는 Phoenix 고유 기능이다. DeepEval은 Phoenix 내장 evaluator를 대신해 점수를 계산하고, 실험 run·annotation으로 남긴다. 에이전트↔Phoenix 관측 계약(스팬 비수신)과는 별개다.
- **Phoenix 내장 보존 삭제 비활성:** `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`으로 고정하고 UI/API에서도 보존 정책(`project_trace_retention_policies`)을 만들지 않는다. Phoenix가 떠 있는 동안에도 백그라운드 삭제 작업이 돌지 않는다.
- Phoenix는 기동할 때 마이그레이션을 실행한다. 핀하지 않은 버전으로 띄우면 §5.5에 따라 인젝터가 적재를 멈춘다. 첫 설치·버전 교체 때는 Job `aura-phoenix-migrate-<version>`(`python -m phoenix.server.main db migrate`)이 먼저 스키마를 만든다.
- Phoenix 기동 시 `project_trace_retention_policies`에 기본 행(id 0 · `max_days=0`)이 생기는데, 0일은 삭제하지 않는 값이라 그대로 둔다.
- `PHOENIX_POSTGRES_{HOST,PORT,DB,USER,PASSWORD}`(ConfigMap `aura-pg-dsn` · Secret `aura-pg-app`) · `PHOENIX_SQL_DATABASE_SCHEMA=phoenix` · 인증 비밀 `aura/aura-phoenix`(`ensure-phoenix-secret.sh`가 없을 때만 생성) · 비루트(65532) · 읽기 전용 루트 FS + `/tmp` emptyDir.
- **연결 경로(실측 완료 2026-12-23):** Phoenix 23.2.0(SQLAlchemy+asyncpg)과 인젝터(sqlx) 모두 랩 Pooler와 같은 PgBouncer 1.26.1 **transaction 모드**에서 마이그레이션·적재·조회가 된다(`deploy/dev/otlp-ingester/run-live-tests.sh`). 전용 session Pooler는 두지 않는다.

## 7. DeepEval · Phoenix 실험

개발자 PC DeepEval 스위트와 골든셋 추출 스크립트 계획은 **폐기**한다(2026-12-26). 평가는 클러스터 Job으로 돌린다.

DeepEval 평가는 에이전트 관측 파이프라인의 쓰기가 아니라 **Phoenix 실험 기능의 확장**이다.

| 항목 | 결정 |
|------|------|
| 실행 | Admin 헤더 테넌트 컨텍스트 · Evaluations 탭 · control-admin이 ns **`aura`** 에 Job 생성 |
| 입력 | Phoenix 데이터셋(테넌트 스코프 없음) · 선택 테넌트 에이전트(+ platform `global`) · DeepEval 메트릭 **전부**(내장 + custom). `GET /v1/evaluations/metrics`는 DeepEval 3 내장 클래스 이름과 한 줄 설명을 전부 준다. Admin은 추가 클래스 이름과 custom `GEval`을 보낼 수 있다 |
| 에이전트 호출 | Gateway `POST /v1/agent/invoke` · 평가 principal `aura-eval` · `stream=true` · Job projected token(`aura-eval-job` · audience `aura-gateway`) |
| 트레이스 | 기존 경로 NATS `aura.otel.traces` → 인젝터. Job이 Phoenix로 스팬을 직접 보내지 않음 |
| 점수 | DeepEval 지표를 Phoenix 실험 run annotation으로 건별 기록 · `trace_id`로 연결 |
| HITL | 평가 principal `aura-eval`은 `required` 도구를 사람 승인 없이 통과. `deny`는 유지. Gateway가 평가 런 승인 증명을 내고 `mcp_invoke`가 검증. HMAC만으로는 부족하고 TokenReview로 Job SA를 확인한다 |
| 기억 | 평가 턴은 `aura.tasks.memory.capture`를 내지 않음. Chat History·topic LTM에 남기지 않음. 예제마다 새 `session_id` |
| 보존 | 트레이스만 5일. 데이터셋·실험·결과는 ops가 지울 때까지 유지 |
| Judge | LLM Gateway 경유 |
| 복구 | `phoenix` 스키마 백업·복구는 운영 후 재결정 |

데이터셋에 필요한 필드가 없는 메트릭은 Job이 해당 예제를 실패로 기록한다.

## 8. 단계

| # | 단계 | 검증 |
|---|------|------|
| 1 | **속성 정책 라이브러리** — Node·Rust·Python 허용 목록 확장 · 원문 opt-in redact/절삭 · 검사 순서 통일 · 공용 fixture · Node 마스킹 자체 포함 | 3언어 fixture 테스트 PASS · `check-otel-function-nats-pg.sh` PASS |
| 2 | **`traceparent` 전파** — NATS 헤더(Gateway→브리지→`agent_invoke`→`mcp_invoke`) · LLM Gateway HTTP 헤더(+`X-Aura-Session-Id`/`X-Aura-Run-Id`) | 왕복 보존 테스트 — **코드 완료** |
| 3 | **NATS 스팬 exporter 래퍼 + LLM Gateway 스팬** — Node·Python·Rust `aura.otel.traces` 배치 발행(≤64스팬·512 KiB)·드롭 · `llm-gateway` `aura-nats` 연결 · TTFT/TPOT · 엔진 스냅샷 · opt-in 헤더 | 가짜 구독자 테스트 · 드롭 테스트 — **코드 완료** · opt-in SoR `tenant_meta.capture_content` → resolve → `agent_invoke` 헤더 송신(§4) |
| 4 | **`agent_invoke`/`mcp_invoke` 스팬** — agent·tool 스팬(Node·Python) · LLM 중복 금지 | 단위 — **코드 완료 · 랩 PASS**(2026-12-23 · `agent.run`→`agent.invoke`→`llm`·`tool`→`mcp.invoke` 한 트레이스 · Fission Router가 덮어쓰는 `traceparent`는 `x-aura-traceparent`로 우회) |
| 5 | **OTLP 인젝터** — `services/otlp-ingester/`(Rust) · NATS Core 구독·더블 버퍼·SQLx 벌크 INSERT·누적 컬럼·5일 보존 삭제·리비전 검사(§5) · `deploy/k8s/otlp-ingester/` | Phoenix 적재 결과 비교 픽스처 · 채널 포화 드롭 · 리비전 불일치 거부 — **코드 완료 · 로컬 E2E PASS**(`deploy/dev/otlp-ingester/run-live-tests.sh`) · **랩 PASS**(2026-12-23 · 트레이스가 Phoenix GraphQL로 조회됨) |
| 6 | **Phoenix 매니페스트** — `deploy/k8s/phoenix/` · `replicas=1` 기본 · `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0` · 스키마·인증 · 연결 경로 실측 | 로컬 실측 PASS(transaction PgBouncer · 비루트 · 인증) · **랩 PASS**(2026-12-23 · 로그인 → 프로젝트·스팬 조회 · 테넌트 id = 프로젝트명) |
| 7 | **DeepEval Job + Admin Evaluations** — PC 스위트 폐기. ns `aura` Job · Phoenix 실험 annotation · 평가 principal HITL 통과 · Job SA TokenReview · capture 생략 | Job 러너·Evaluations API 단위 테스트 · Admin 탭 |
