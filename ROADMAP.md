# ROADMAP.md

Aura **Agent + MCP Serverless Runtime** 수행 계획. 계약 정본은 [ARCHITECTURE.md](ARCHITECTURE.md).

체크리스트(factory `pm-roadmap-sync`): `- [ ]` 할 일 · `- [x]` 완료 · `- [-]` 취소/불필요/won't-do · `- [~]` 연기(임시; 가능하면 대상 `##`로 이동) 또는 **factory 밖에서 담당자가 맡은 일**(줄 끝 `담당: 이름 · 상태` — 티켓을 만들지 않는다. 끝나면 `[x]`, 손을 떼면 `[ ]`로 되돌린다).

---

## 공개 계획 (2026-12-23)

1. **먼저 고친다** — 아래 «내부 공개 전» 항목. 목록은 더 늘어날 수 있다.
2. **내부 사용자에게 연다** — 지금 개발 서버에서. 나머지는 쓰면서 고친다.
3. **외부에 연다(추후)** — 개발 서버와 별개로 NPU 77번 서버에 Aura를 새로 설치해 외부에서도 쓸 수 있게 한다.

**내부 공개 전에 고칠 것**

- [x] **Gateway 상태 공유** — 요청 제한·inflight를 파드 메모리에서 JetStream KV로 이관(재시작해도 유지 · 유실된 실행은 900초 뒤 자동 해제) — **랩 적용(2026-12-23)**. Gateway는 **1대 유지**: 2대로 늘리려면 실행 정보(`RunRegistry`)·`after_seq` 버퍼(`RunHub`)·승인 대기 상태도 먼저 공유해야 함(미착수 · 필요해지면) — [`gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md#gateway를-2대로-늘리기-전에)
- [x] **`AURA_DLQ` 적재** — **랩 적용(2026-12-23)** · task-bridge가 답을 받지 못한 agent·mcp task를 `aura.dlq.tasks.*`에 저장한 뒤 Term — [`dlq-replay.md`](deploy/docs/dlq-replay.md)
- [x] **CI 확대** — 모든 PR에서 Node·Python·UI 테스트와 `check-*.sh` 실행(`tests.yml` · `run-tests.sh`) · `rust.yml` 경로 제한 제거(2026-12-23)
- [x] **Node 런타임 버전 고정** — **랩 적용(2026-12-23)** · `node-env`·`node-builder` `1.35` + digest(Node 22.22.3) · `latest`는 CI가 거부(`check-image-pins.sh`) — [`infra-version-pins.md`](deploy/docs/infra-version-pins.md)
- [x] **긴 실행의 중복 방지** — **랩 적용(2026-12-23)** · 시작되지 않은 것이 확실한 task만 다시 시도하고, 결과를 모르면 실행하지 않고 실패로 알림. 보장 범위 — [`nats-task-bridge.md`](deploy/docs/nats-task-bridge.md) «실패 분류»
- [x] **에이전트 DB 계정 분리** — **랩 적용(2026-12-23)** · agent-invoke가 `agent_checkpoints`에 추가·읽기만 하는 전용 계정으로 접속 — [`agent-checkpoints.md`](deploy/docs/agent-checkpoints.md#db-계정)
- [~] **백업 기반** — 암호화 백업·빈 환경 복구 스크립트와 안내서는 구현, 임시 환경에서 복구 확인 · **저장 장소=Cloudflare R2 버킷 준비(2026-12-29) · 자동 백업은 꺼 둠 · 실제 백업은 아직 없음** — [`backup-restore.md`](deploy/docs/backup-restore.md) · **담당: 민경**

**완료 항목 재확인 (2026-12-23)** — `[x]` 항목을 코드·랩과 대조해 찾은 문제다. 아래 내용이 다른 절의 `[x]`보다 우선한다. **담당: 민경** · 별도 표시가 없으면 착수 전.

내부 공개 전:

- [x] **메모리 저장 실패 때 재시도** — **랩 적용(2026-12-24)** · 일시 오류는 간격을 두고 다시, 끝내 실패하면 `AURA_DLQ` · 다시 처리해도 한 번만 저장 · 잘못된 사실 하나는 그것만 건너뜀 — [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md) · `smoke-memory-capture-retry.sh`
- [x] **옛 기억 교체** — **랩 적용(2026-12-24)** · 이어진 주제의 요약은 한 행으로 갱신 · 같은 사실은 사용자별로 한 번만 저장 · 바뀐 사실은 확실할 때만 옛것을 닫음 — [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md) «사실 합치기 · 교체» · 이미 쌓인 중복 정리는 별도
- [x] **LLM 오류 표시** — **랩 적용(2026-12-24)** · LLM 오류(중간에 끊긴 스트림 포함)를 실행 오류로 끝내고 Chat이 안내 문장으로 표시 · LLM Gateway가 끊긴 답을 캐시하지 않음
- [x] **도구를 못 불러왔을 때** — **랩 적용(2026-12-24)** · 못 불러온 도구 서버를 모델과 사용자에게 알림 · 실패한 도구 호출을 모델에 문장으로 전달
- [x] **실행 중단** — **랩 적용(2026-12-24)** · 중단하면 진행 중인 LLM 호출을 끊고 그 뒤 도구를 실행하지 않음(Node·Python) · 이미 보낸 도구 호출은 되돌리지 못함
- [x] **도구 응답 대기 시간** — **랩 적용(2026-12-24)** · agent의 도구 대기를 27초로 늘림(rpc-bridge 25초보다 길게) · 다른 RPC는 5초 그대로
- [x] **큰 첨부** — **랩 적용(2026-12-24)** · LLM Gateway가 Chat 첨부 최대치(5MB × 10개)까지 받음 · 넘으면 413 · 파드 메모리 512Mi — [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md)
- [x] **긴 답변 잘림** — **랩 적용(2026-12-24)** · 기본 출력 한도를 LLM Gateway 한 곳에서 4096토큰으로 정함(전에는 여러 곳에서 1024) · 한도에 걸리면 Chat이 안내하고 잘린 도구 호출은 실행하지 않음 — [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md) «답변 길이»
- [x] **Admin UI 번들 등록** — **랩 적용(2026-12-24)** · 등록할 때 서버가 `sig_uri` 표시를 채워 zip 번들이 실행됨 · 실제 서명 검증은 «외부 공개» 참조
- [x] **관리 API 권한 검사 보강** — **랩 적용(2026-12-24)** · [`chat-self-service.md`](deploy/docs/chat-self-service.md) «경계»
- [x] **HITL 관찰 기록 보완** — **랩 적용(2026-12-24)** · `on`에서 막힐 호출을 `shadow`에서 이유와 함께 한 번씩 기록 · 관찰한 뒤 `on`으로 전환함 — [`hitl-approval.md`](deploy/docs/hitl-approval.md) «감사»
- [x] **서비스 로그** — **랩 적용(2026-12-24)** · Gateway·auth·rpc-bridge·LLM Gateway(`crates/aura-log`)
- [x] **Gateway 복구·메모리** — **랩 적용(2026-12-24)** · NATS에 계속 재연결하고 끊긴 동안 readiness 실패 · 끝난 실행은 300초 뒤 삭제 — [`services/gateway/DESIGN.md`](services/gateway/DESIGN.md)
- [~] **자격 증명 정리 · 장애 알림** — 운영 자격 증명 교체 · `sql-mcp` 전용 계정 · 서비스가 멈췄을 때 알림
- [x] **NATS 접속 제한** — **랩 적용(2026-12-24)** · 인증서가 있는 클라이언트만 암호화해서 접속 · 클러스터 밖 포트 없음 — [`nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md)
- [x] **NATS 장기 끊김 복구** — **랩 적용(2026-12-24)** · Node·Python 클라이언트가 재연결을 포기하지 않음 · 끊긴 동안의 요청은 5초 안에 실패하고 나중에 실행되지 않음 — [`services/nats-tls/DESIGN.md`](services/nats-tls/DESIGN.md)

쓰면서 고칠 것:

- [~] **서브에이전트** — `cfg.sub_agents`(내부·A2A)가 LangChain 도구로 등록되지 않아 호출되지 않음 · 테스트는 가짜 `createAgent`만 사용
- [~] **Chat** — 실행 중 대화 전환 · 빌더의 그룹 공개에 그룹 선택이 없음 · 다시 연 대화의 피드백 · 새 버전에서 사라지는 즐겨찾기
- [~] **연결되지 않은 Chat 기능** — frontend tool · cfg `reasoning` · `STATE_SNAPSHOT` 발행 · A2UI 입력값 전달과 `Citation` · Python `emit_a2ui`
- [~] **7일 초안 정리** — CronJob에 테넌트가 비어 있어 아무것도 지우지 않음 · 테넌트 하나만 처리
- [~] **Admin 설정 반영** — agent Overlay가 실행에 쓰이지 않음 · Secrets 화면의 Secret을 번들 입력에 연결할 수 없음 · agent에서 custom MCP 호출 불가
- [~] **공정성** — 테넌트당 동시 실행 20개 허용, agent Function의 처리 자리는 전체 약 8개 · 부하 시험 필요
- [~] **`aura-auto` 라우터** — 공급자에 모델이 지정돼 있으면 고른 모델이 요청에 쓰이지 않음(지금은 모델이 하나라 영향 없음)
- [~] **DLQ Replay 도구** — `nats` CLI가 있는 실행 환경 필요
- [~] **Streamable HTTP(Python)** — `fetch`가 연결되지 않음(지금 쓰는 곳 없음)

기록 정정:

- control-admin은 Rust로 전환되지 않았다. 랩과 제품 이미지는 Node(`services/control/Dockerfile`)이고 Rust 바이너리는 stub이다.
- `agent-invoke/rs` · `mcp-invoke/rs`는 저장소에 없다. Function은 Node·Python만 쓴다.
- 과금은 조회 API(`GET /v1/billing/usage`)만 있고 화면은 없다. Fallback은 구현됐지만 랩의 모델 서버는 하나다.
- 고위험 테넌트 격리(kata)와 복구 훈련 캘린더는 정책·문서까지다. 아카이브·파기는 실제 제품 데이터로 실행된 적이 없다.

**외부 공개(추후)**

- [~] **입력 시크릿 토큰 분리 (외부 공개 전 필수)** — 번들이 없는 별도 서비스만 입력 시크릿을 읽고, 호출에 필요한 값만 전달 · 설계 완료 · 구현 보류. **직원 누구나 번들을 올리게 하거나 외부에서 만든 번들을 쓰면 그 전에 끝낸다** · 그때까지 번들은 정해진 사람만 올린다 · **담당: 민경**
- [~] **번들 서명 검증** — 지금은 등록할 때 `sig_uri` 표시만 채우고 서명을 확인하지 않음 · **외부 공개 전까지 보류(2026-12-28)**
- [~] **NPU 77번 서버에 새로 설치** — 개발 서버와 분리된 외부용 환경 · 시점과 외부 공개 전 요건은 미정 · NPU는 76번·77번 2대(2026-12-30 정정, 이전 기록 67번)
- [~] **볼륨 저장 암호화** — PostgreSQL · RustFS · NATS JetStream 볼륨을 암호화 디스크에 두는 방식 확정과 적용 — [`deploy/SETUP.md`](deploy/SETUP.md) «전제» · **방식 확정(2026-12-28) · NPU 77번 서버 설치 때 K3s 설치 전에 적용** · 개발 서버에는 적용하지 않음 · 암호화 전후 디스크·DB 처리량을 재고 약 5%를 넘는 속도 저하면 적용을 멈춤(2026-12-30) · 결정은 아래 결정 로그

---

## 결정 로그

| 날짜 | 결정 | 근거 |
|------|------|------|
| 2027-01-01 | **LLM 파이프라인 공유 crate는 Nopsy 저장소** — Aura·Nopsy 게이트웨이 바이너리는 유지. Aura는 `nopsy-common`·`nopsy-guardrail`·`nopsy-cache`를 git/`[patch]`로 소비하고, `nopsy-route`는 소비하지 않으며 `ModelRouter`·`EndpointRouter`를 직접 구현한다. 프로파일=`aura only`·`aura + nopsy`·`nopsy only`·외부 API. `aura + nopsy` 앞문은 Aura, Nopsy 캐시는 `Cache-Control: no-store`, Nopsy VirtualKey·가드레일은 유지. 쿼터·`$` 예산·바이너리 통합은 범위 밖. 현행 LLM Gateway가 crate를 소비한다 | §1 #23 · §9.4 · [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md) · 아래 «후속. Nopsy 공유 crate 소비» |
| 2027-01-01 | **홉 계약 고정** — Aura가 PII Vault 왕복·출력 복원. Nopsy 홉 키는 `vault_roundtrip: false`로 검사·차단만. Aura 캐시는 `nopsy-cache` 프로파일 `aura`(현행 규칙)와 Valkey L2, L3 끔. Fallback·circuit은 1단 다음 Aura, 2단은 현재 URL. 키 Secret·`allowed_models` 실제 이름·`GET /v1/models`·git `rev` 핀. Function egress는 LLM Gateway만 | §1 #1 · §1 #23 · §9.4 · Nopsy `ARCHITECTURE.md` §3.13 |
| 2027-01-01 | **아키텍트 검토 반영** — 캐시 프로파일 `aura`는 현행 exact-match 전부(`tool_calls` 저장, stream 키 제외, 해석된 모델). `408`·`429` 외 `4xx`는 폴백 금지. Aura는 `nopsy-route`를 소비하지 않고 trait만 구현. embeddings도 같은 홉. 매핑 없는 테넌트 `403`·Secret 요청마다 다시 읽음. 홉 ML은 Aura만. `[patch]`는 Cargo.toml에 커밋하지 않음 | §1 #23 · §9.4 · Nopsy `ARCHITECTURE.md` §3.13 |
| 2026-12-23 | **스팬 exporter = 의존성 없는 Aura tracer (표준 OTel SDK 미사용)** — Node `trace.js`·Python `aura_otel_trace.py`가 OTLP protobuf를 직접 인코딩(Rust는 `opentelemetry-proto`) · 3언어 동일 바이트 fixture · Function 아카이브·테넌트 허용 패키지·번들 정적 분석 규칙 무변경 · Gateway가 런 루트 스팬 `agent.run`(done/error 이벤트에서 종료) · 브리지는 `traceparent`만 중계 | §9.9 · [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md) §1·§2.1 |
| 2026-12-26 | **DeepEval = Phoenix 실험 확장 · PC 스위트 폐기** — 스팬 수집은 기존. 데이터셋·실험·점수는 Phoenix 실험 API. 트레이스만 5일. 평가는 ns `aura` Job + Admin Evaluations. 메트릭은 DeepEval 전부. 평가 principal은 HITL `required` 통과. Gateway는 Job SA TokenReview로 평가 런 출처를 확인. 평가 턴은 Chat History·memory capture에 남기지 않음. 스키마 복구는 운영 후 | §9.8 · §9.9 · [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md) §7 · [`hitl-approval.md`](deploy/docs/hitl-approval.md) §4.5 |
| 2026-12-23 | **관측 수집 = Rust OTLP 인젝터 (`aura-otlp-ingester`)** — Phoenix(Python) 메모리 큐 OOM 위험(상한 기본 2만 스팬≈1GiB) 해소 · 컴포넌트 → NATS Core **`aura.otel.traces`** 발행(JetStream 금지 · protobuf 배치 ≤512 KiB · `llm-gateway` `aura-nats` 연결) → 인젝터 queue-group 구독 · 상한 `mpsc`+더블 버퍼 · 런타임 `sqlx::query`+`PgPool`(Pooler) 벌크 INSERT로 `aura-pg` `phoenix` 스키마 적재 · Phoenix는 **읽기 전용 · 기본 1대 · 내장 보존 삭제 비활성(`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`)** · 5일 보존 삭제는 인젝터만 수행 · 핀한 `alembic_version` 불일치 시 적재 중단 · `span_costs` 미계산 · 대상 내부 NPU/K3s | §1 #17 · §3.1 · §9.9 · [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md) §5 |
| 2026-12-23 | **에이전트 관측 = Phoenix + DeepEval (Opik 대체)** — 컴포넌트 → Phoenix **OTLP/HTTP 직접**(Collector 없음 · NATS에는 `traceparent`만) · project=`tenant_id`(`x-project-name`) · **ops 전용** · `aura-pg` 스키마 `phoenix` · 보존 **5일** · 백업 대상 아님(WAL 혼입 감수) · 원문은 **테넌트 opt-in**(골든셋 예외) · 엔진 vLLM/SGLang/ollama · **엔진 스냅샷을 스팬에**(CLEAR 준비) · DeepEval **개발자 PC 먼저** · 속성 정책=`services/otel`·`crates/aura-otel`·Python 3종 fixture 패리티 | §1 #17 · §9.2 · §9.9 · [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md) · 아래 «Agent 관측» |
| 2026-12-21 | **도구 실행 승인(HITL) = 플랫폼 강제** — 정책 `control_tool_policies`(플랫폼·테넌트 · `auto`/`required`/`deny` · 등급 4단계) · 에이전트 cfg는 조임만 · **미등록=`auto`**(명시 등록만 승인) · 조회 실패=거부 · 게이트 1차 `agent_invoke` `bindMcp` + 2차 `mcp_invoke` · 결정 증인=Gateway Ed25519 증명(인자 JCS 해시 결속 · 비밀키 Gateway만) · 거부/타임아웃=도구 결과 · 감사=`aura.events.agent.hitl.*` → `svc-control` consumer → `control_audit`. **대기=1단계 in-process**(`functionTimeout` 120s 내 · 기본 60s) → 2단계 AG-UI interrupt·resume. MCP `annotations`는 표시 힌트만 | §1 #22 · §9.8 · [`hitl-approval.md`](deploy/docs/hitl-approval.md) · 아래 «HITL 거버넌스» |
| 2026-12-21 | **멀티에이전트 외부 연동 = A2A v1.0 (경계 전용)** — 내부 에이전트끼리는 기존 `sub_agents`(NATS·같은 Function) 유지, 제3자 에이전트만 `agent_invoke` 안 A2A JSON-RPC 클라이언트(`aura:a2a`)로 호출. MCP 대칭(#12)과 같은 모양. 공식 SDK(`a2a-sdk`/`@a2a-js/sdk` 1.0)는 도입하지 않고 최소 JSON-RPC만 직접 구현(Function deps 증가 회피). inbound(Aura를 A2A 서버로 노출)=P3 미결정 | §1 #21 · [`agent-a2a.md`](deploy/docs/agent-a2a.md) |
| 2026-12-21 | **오버레이 키·값 분리(`user_meta` + `user_meta_items`) · 공개 범위 · `control_input_bindings` 통합** (12-17 제거 후보 철회) — `user_meta`에서 JSONB `config`·`secrets_ref`를 제거하고 공개 범위(`visibility`=`private\|group\|tenant`, `owner_principal`, `group_id`) 헤더만 두며, 값·시크릿 참조는 하위 `user_meta_items`(`overlay_id`, `key`, `value \| user_secret_id \| secret_ref`)로 분리(기존 `control_input_bindings` 흡수·제거). resolve는 `overlay_id` 지정 시 번들+오버레이 공개 범위를 모두 검사 후 항목 병합하고, 미지정 시 `user_meta` 조회 없이 번들 기본값+번들 공개 범위만 검사 | §1 #12 · §6.1.1 · [`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md) §9 · [`svc-control-resolve.md`](deploy/docs/svc-control-resolve.md) |
| 2026-12-17 | **오버레이(`user_meta`) = 제거 후보 · 당분간 유지** — 랩 실측 행 0 · `control_audit` 오버레이 기록 0 · 카나리=버전+가시성, 디버그=ephemeral, 키·값=입력 항목+바인딩, 동작=내 에이전트로 모두 대체. 비용=resolve마다 빈 SELECT · cfg 병합 단계 · 시크릿 경로 3갈래 · 안 쓰는 Admin 메뉴. 유지 이유=급하지 않음·고객 환경 미확인. 재검토 시 0이면 UI→resolve→문서 순 제거(테이블 DROP은 wipe/마이그레이션) | [`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md) §9.1 |
| 2026-12-16 | **번들 입력 항목 + 개인 시크릿 + 바인딩 (설계)** — 번들=`source_meta.inputs`(이름·설명·type·secret·required·`user_editable` 기본 false) + 관리자 값(`config`·`secret_refs`) · zip `config.schema.json`=미리 채우기만 · 사용자=프로필 "시크릿 관리"(시크릿 1개=값 1개) + 빌더 MCP 선택 시 **바인딩**(사용자×MCP 이름×항목 · 에이전트 cfg에 값 없음) · 실행=호출 principal 바인딩 → 관리자 값 · 끊긴 개인 ref=오류(폴백 없음) · 저장=ns `aura-mcp-secrets` K8s Secret + mcp-invoke K8s API `get`(동적 Secret은 마운트 불가) · 오버레이=Admin 운영 도구로 축소·`secrets_ref` 레거시 | §1 #12 · [`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md) · 아래 M6.2 |
| 2026-12-15 | **LLM 토큰 스트리밍 본배선 (M3 목표 완결)** — M3 목표 "`aura.stream.*` 토큰 스트리밍"은 프레임·Gateway SSE 통로만 완료로 처리됐고, LLM Gateway가 `stream:false` 고정(DESIGN non-goal "streaming SSE 본배선", 후속 항목 미등록)이라 답이 `token` 1개로 왔다. LLM Gateway `stream:true` → 공급자 SSE 조각 즉시 전달 + 마지막 완성 본문(Fallback=**첫 조각 전까지만** · 이후 `stream_interrupted`) · client.js/py `onDelta`/`on_delta` · `GatewayChatModel` `_streamResponseChunks`/`_astream` · agent LangGraph `messages` 모드 → 토큰마다 `token` 프레임. §9 "첫 `token` 프레임까지(LLM TTFB)" 체감 목표의 전제 | [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md) · [`services/agent-invoke/DESIGN.md`](services/agent-invoke/DESIGN.md) · `check-llm-gateway.sh` |
| 2026-12-14 | **BYO 표준 프로토콜 운용** — BYO MCP/Agent는 Aura 계약 불요·업계 표준만. **MCP**=공유 `mcp_invoke`(nodejs/python env) Streamable HTTP 중계 **확정·구현됨**(브리지 dumb · sidecar 비기본). **Agent**=백엔드 표준 미고르(A2A·OpenAI-compat 등; AG-UI=Chat↔Gateway 유지) → 공용 `agent_invoke` 어댑터 **후속** · 브리지에 프로토콜 로직·LLM Gateway 흡수 금지 | §1 #12 · [`mcp-streamable-http.md`](deploy/docs/mcp-streamable-http.md) · 아래 M3.5 `[~]` · 미결정 |
| 2026-12-14 | **Platform catalog ACL** — visibility=`private\|group\|tenant\|global`(`public`=`tenant` alias) · `global`=platform 테넌트(`AURA_PLATFORM_TENANT_ID`) source만 · MCP grant `tenant`/`global` 대칭 · list/resolve 이중 TX 합성(RLS 구멍 없음) · 테넌트 간 복제/Promote **보류** · Chat은 `global` 설정 불가 | [`chat-identity-acl.md`](deploy/docs/chat-identity-acl.md) · §6.1 · 아래 Chat UI UX |
| 2026-12-07 | **인프라 핀** — NATS `2.15.3` · RustFS `1.0.7` · KEDA **2.20.2 유지**(Fission compat; 2.21 보류) · CNPG `0.29.2`/PG16 유지 · Fission **1.27.0 유지**(#3596 Untap 픽스 미릴리스). **완화:** async `concurrency:2` · async `requestsPerPod:4` · async `poolsize:1` · sync `poolsize:2` (근본 대체 아님; sync rpp 기본 1). 게이트=`#3596` 포함 태그 후 router+executor 업 | [`infra-version-pins.md`](deploy/docs/infra-version-pins.md) · [`fission-poolmgr-leak-mitigation.md`](deploy/docs/fission-poolmgr-leak-mitigation.md) · `check-fission-poolmgr-mitigation.sh` |
| 2026-12-06 | **Capture topic LTM v1.0** — capture=topic route→summarize→triple→`persist_capture_result`(items+graph 단일 TX)→embed; 4유형 의미 재정의(ENUM 유지); consolidate **유형 승격 CronJob 퇴역**; `memory_topic_summaries` 라우팅 SoR; graph drill-down tool=후속 | §1 #7/#9 · §5 · [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md) |
| 2026-11-17 | 제품 = Agent/MCP Serverless Runtime reboot (헬프데스크 계승 아님) | 기획 확정 |
| 2026-11-17 | 메모리 = Alibaba 4유형 (`short_term`/`long_term`/`episodic`/`semantic`), 단일 PG + vector + BM25 + graph | 기획 확정 · **2026-12-06 topic LTM으로 의미 재정의**(ENUM 유지) |
| 2026-11-17 | 메모리 PG 유일 쓰기 = `svc-memory`; 컨트롤 메타 = `svc-control` | 기획 확정 |
| 2026-11-17 | **Serverless = Fission + KEDA NATS JetStream MQT** (OpenFaaS·bare KEDA Deployment 폴백 없음) | 기획 확정 |
| 2026-11-17 | **실행 이원화**: `aura.tasks.*` = MQT + scale-to-zero; `aura.rpc.*` = Core RR + **minReplicas ≥ 2** (RPC에 scale-to-zero 금지) | P0: Core RR은 JetStream lag로 깨울 수 없음 → No Responders |
| 2026-11-17 | **임베딩 = 방안 B**: `memory_embeddings` LIST 파티션(`model_key`) + 파티션별 `halfvec(N)` 표현식 HNSW. 부모는 차원 미지정 `halfvec`. `vector` HNSW·단일 `vector(1536)` 고정 테이블 rewrite 경로 비채택 | pgvector: 무차원 컬럼 직접 HNSW 불가; vector HNSW≤2000 / halfvec≤4000; 10년 모델 교체 시 DETACH/DROP |
| 2026-11-17 | **PG 접근 = Connection Pooler 필수** (PgBouncer 또는 CNPG Pooler, transaction pooling). RLS는 `set_config('app.tenant_id', $1, true)`만. Function→PG 직접 연결·세션 GUC 금지 | FaaS 오토스케일 시 max_connections 고갈·풀 재사용 테넌트 오염 |
| 2026-11-17 | **UX 스트림 = `aura.stream.<run_id>`** (NATS Core, 유실 허용) + Gateway SSE/WS 브리지. 완료 정본은 `aura.events.agent.invoke.done`. 대화형 기본은 스트림 필수 | 배치 done-only는 수초~수십 초 UX 불가 |
| 2026-12-05 | **클라이언트 SoR = AG-UI 엣지(양방향)** — 내부 `aura.stream` Aura 프레임 유지·Gateway 번역; 업링크 exact `aura.control.<run_id>`(cancel/HITL/tool_result/a2ui.action); GenUI=A2UI on AG-UI `CUSTOM`. 풀스택 B(`stream`=AG-UI)=후속 | §1 #13 · §3.5 · [`gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md) · [`chat-ui.md`](deploy/docs/chat-ui.md) |
| 2026-12-05 | **AG-UI 풀스택 B+** — `aura.stream`=AG-UI+`seq`; agent emit START/CONTENT/END·ARGS·stable IDs; Gateway pass-through·`after_seq` buffer; RunAgentInput normalize; 202+SSE SoR | §1 #13 · §3.5 · §7 · [`gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md) · [`chat-ui.md`](deploy/docs/chat-ui.md) |
| 2026-12-05 | **Chat UI UX = CopilotKit 패턴 참고·패키지 비도입** — Runtime/`HttpAgent`/호스티드 필수 금지; HITL 폼·툴 카드·frontend tools·`after_seq` reconnect·state 패널을 자체 `ag-ui-client`+A2UI로 | [`chat-ui.md`](deploy/docs/chat-ui.md) · 아래 Chat UI UX 슬라이스 |
| 2026-12-07 | **Aura Chat = 갤러리+CreateAgent 빌더+AG-UI** — 참고 출처 DidimAgentBuilder 소개서(문서만·코드/UI `Didim*` 금지). secrets/Key UI=admin. `source_meta.ephemeral`+publish+7일 retire GC. ACL·스케줄·ops 대시보드·History UI=후속. Suggestions/첨부=won't-do(MVP) | [`chat-ui.md`](deploy/docs/chat-ui.md) · §6.1.1 · 아래 Chat UI UX |
| 2026-12-08 | **Chat UI Prod 고도화** — AuthN(local+oidc)/ACL/History/favorites/첨부/피드백/셀프서비스/Admin ACL/STATE_SNAPSHOT **코어+본배선**(`[x]`). 스케줄/ops·Suggestions=won't-do · P1 잔여 | [`chat-ui.md`](deploy/docs/chat-ui.md) · [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · 아래 Chat UI UX |
| 2026-12-09 | **AuthN oidc edge** — oauth2-proxy 매니페스트 · `/auth/oidc/exchange` · nginx `/oauth2/` · 동일 HMAC JWT | [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · `smoke-oidc-auth.sh` |
| 2026-12-09 | **STATE_SNAPSHOT + messageId bubbles** — AG-UI text per `messageId` · wholesale state panel | [`chat-state-snapshot.md`](deploy/docs/chat-state-snapshot.md) · `check-chat-state-snapshot.sh` |
| 2026-12-09 | **Chat P1 RTL 게이트** — 갤러리 필터 · CreateAgent dirty · HITL/`subscribeRun` 재연결 · `check-chat-rtl` | [`chat-rtl-p1.md`](deploy/docs/chat-rtl-p1.md) |
| 2026-12-09 | **Chat API 관측 토스트** — sources/history/favorites/groups list `ApiError`(401/403/5xx)≠`[]` · ErrorToast | [`chat-ui.md`](deploy/docs/chat-ui.md) · `api-error.ts` |
| 2026-12-09 | **Chat Pretendard 로컬 번들** — `pretendard` npm dynamic subset · jsDelivr CDN 제거 · `check-chat-ui` 게이트 | [`chat-ui.md`](deploy/docs/chat-ui.md) · `services/chat-ui` |
| 2026-12-09 | **Local Auth Chat UI** — Login·JWT 세션·본인 `POST /auth/password` · Admin ACL Set password(`PUT /auth/users`) · oidc 시 Chat local 폼 숨김 · 셀프가입/이메일 reset 비채택 | [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · [`admin-acl-crud.md`](deploy/docs/admin-acl-crud.md) |
| 2026-12-09 | **Login tenant name** — `POST /auth/login` `tenant_id` = UUID \| `tenant_meta.display_name` resolve · 응답·JWT는 UUID · Chat Login name 우선 | [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) |
| 2026-12-09 | **control-admin dual auth** — ops bearer **또는** HMAC user JWT(Chat allowlist) · claims→`X-Aura-*` · `smoke-chat-login-e2e` | [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · `principal-hmac.js` |
| 2026-12-09 | **Admin ACL CRUD live** — principals/groups/members · agent visibility · MCP grants · Admin `/acl` | [`admin-acl-crud.md`](deploy/docs/admin-acl-crud.md) · `smoke-admin-acl-crud.sh` |
| 2026-12-09 | **Chat self-service live** — `/v1/me`·groups · owner visibility/retire · 헤더 유저/로그아웃 | [`chat-self-service.md`](deploy/docs/chat-self-service.md) · `smoke-chat-self-service.sh` |
| 2026-12-08 | **AuthN local 기본** — Dex 비동봉 · PG `local_auth_credentials`+bcrypt · `aura-auth` 엣지 · 고객 SSO=oidc 후속 · etcd 자격 SoR 비사용 | [`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · `services/auth/` · `smoke-local-auth.sh` |
| 2026-12-09 | **ACL enforce live** — `AURA_ACL_ENFORCE` · resolve `acl_denied` · list principal 필터 · mcp-invoke 403 · tools∩grants | [`chat-identity-acl.md`](deploy/docs/chat-identity-acl.md) · `acl_gate.rs` · `smoke-acl-enforce.sh` |
| 2026-12-09 | **History HTTP live** — `memory_chat_sessions` list/rename/hide/hydrate · capture TX upsert · recall+admin proxy | [`chat-history-memory.md`](deploy/docs/chat-history-memory.md) · `smoke-chat-history.sh` |
| 2026-12-09 | **Favorites SoR live** — `control_favorites` list/star/unstar · Gallery 토글 · admin HTTP | [`chat-favorites.md`](deploy/docs/chat-favorites.md) · `smoke-chat-favorites.sh` |
| 2026-12-09 | **Chat attachments live** — `refs/`presign PUT · DragOverlay · invoke `input.attachments` | [`chat-attachments.md`](deploy/docs/chat-attachments.md) · `smoke-chat-attachments.sh` |
| 2026-12-09 | **Chat feedback live** — 👍👎 `control_chat_feedback` · audit · MessageThread SoR | [`chat-feedback.md`](deploy/docs/chat-feedback.md) · `smoke-chat-feedback.sh` |
| 2026-12-08 | **Chat UI Prod 안정성·정합성 (아키텍처 권고)** — P0: `subscribeRun`/`after_seq` 재구독 수정 · frontend tool `complete`만 · `listActiveAgents` config 매핑 · CreateAgent dirty→새 ephemeral · Lab settings DEV 격리. P1: 401/403 토스트 · Pretendard 로컬 · 내 agent 수정/retire · RTL. 본배선 순서는 아래 Prod 절 | 아래 Chat UI UX · [`chat-ui.md`](deploy/docs/chat-ui.md) |
| 2026-12-05 | **Lab E2E Suite (A–D · orbstack)** — 오케스트레이터 + register→sources→invoke · memory seed→recall→inject · AG-UI SSE/`seq` · `after_seq` replay · Playwright/CI 비범위 | [`lab-e2e-suite.md`](deploy/docs/lab-e2e-suite.md) · `smoke-lab-e2e.sh` · [`memory-inject-e2e.md`](deploy/docs/memory-inject-e2e.md) |
| 2026-12-05 | **Overlay `secrets_ref` UX** — 1차=placeholder+형식 힌트+랩 quick-pick(`k8s:secret/aura-naver-search`). **후속**=Secret 이름 combobox(list API) → M6.2 | [`admin-ui.md`](deploy/docs/admin-ui.md) · [`secrets-k8s-ref.md`](deploy/docs/secrets-k8s-ref.md) · 아래 M6.2 |
| 2026-12-05 | **시크릿 SoR = K8s Secret + etcd encryption** — OpenBao 값 스토어 비도입 · 앱 암복호화 없음 · Admin combobox=`GET /v1/secrets` · write-only=`PUT /v1/secrets/{name}` · resolve=`secrets_ref` only · materialize=`secrets-resolver` | §9.2 · [`secrets-k8s-ref.md`](deploy/docs/secrets-k8s-ref.md) · 아래 M6.2 |
| 2026-11-17 | **메모리 파티션·TTL**: items=`memory_type` LIST(+ short/episodic 월 RANGE); audit=월 RANGE; short_term **비-HNSW**; 콜드 episodic=Parquet 아카이브 후 DETACH/DROP. Soft delete만으로 bloat 방치 금지 | HNSW RAM/인덱스 비대화·OOM 방지, 10년 운영 |
| 2026-11-17 | **멀티테넌트 HNSW**: 공유 `model_key` + **pgvector ≥0.8 `hnsw.iterative_scan`** 필수; 앱 post-filter 금지. M1 왜곡 테넌트 픽스처 검증. 실패 시 T1 테넌트 해시 파티션 / T2 whale 분리 | 소형 테넌트 전역 Top-K post-filter → Recall 0 |
| 2026-11-17 | **그래프 순회 방어**: edges out+**in** partial(`valid_until IS NULL`); max_depth=2, per_hop_limit=50, visited, supernode cap. M1 인덱스·한도 수치 고정, M4 구현 | 슈퍼노드 1–2홉 fan-out 폭발 |
| 2026-11-17 | **테넌트 Fair Queue**: Gateway Token Bucket + max_inflight **필수**(NATS Account와 독립). 상태=NATS KV 권장. SLO 미달 시 F1 테넌트 subject 샤딩 | 공유 AURA_TASKS FIFO → noisy neighbor 기아 |
| 2026-11-17 | **P2 엔터프라이즈**: 샌드박스(gVisor/Kata)+Egress NP; NATS mTLS·시크릿 TTL 캐시; GDPR content_ref+crypto-shred(2026-12-28 폐기); **LLM Gateway**; sync Warm p95 < 1–2s; PG Multi-AZ/PITR; MaxDeliver+AURA_DLQ | 1만+/10년 보안·비용·컴플라이언스 |
| (M1) | iterative_scan + **PG HA/RPO/RTO 초안** (활성 임베딩 실값은 2026-11-18 행) | M1에서 고정 (BM25·Pooler 제품은 2026-11-18 확정) |
| 2026-11-17 | **sync Warm 단일 홉 p95 ≈ 0.6ms** (`smoke-sync-rpc.sh` n=20, Core local). 연쇄 목표 p95 < 1–2s 유지. async 콜드 p95는 별도 기입 | V0.2 스모크 |
| 2026-11-18 | **PG + Pooler 스모크 계획** 문서화 — [`deploy/docs/pg-pooler-smoke-plan.md`](deploy/docs/pg-pooler-smoke-plan.md) (설치·제품 확정·실측은 M1 V1.1) | M0 권장 체크 |
| 2026-11-18 | **BM25/전문 = stock `tsvector` + `GIN` + `ts_rank`/`ts_rank_cd`** (`content_tsv`). ParadeDB/`pg_search` **M1 비채택** | §6 DDL 기본과 일치; 추가 확장·`shared_preload`·CNPG ImageVolume(PG18+) 없이 Pooler/RLS M1과 병행 가능. 순수 Okapi BM25 품질 갭이 실측되면 이후 `pg_search` 재평가 |
| 2026-11-18 | **Pooler 제품 = CloudNativePG `Pooler`** (`spec.pgbouncer.poolMode: transaction`). 앱 DSN 호스트 = **pooler Service only** (`aura-pg-pooler…`). standalone PgBouncer는 CNPG 미도입 폴백만 | M1 PG HA/PITR과 동일 operator; §2.1·[`deploy/k8s/pg-pooler`](deploy/k8s/pg-pooler/)·`check-pg-pooler.sh`. V1.1 RLS 실측은 `92cccf21` |
| 2026-11-18 | **PG Multi-AZ / PITR 토폴로지 초안** — instances=3 + zone anti-affinity; Barman Cloud WAL+base; **RPO ≤ 5m · RTO ≤ 1h**; recall = RO Pooler(`type: ro`) | §9.6·[`deploy/docs/pg-ha-pitr-topology.md`](deploy/docs/pg-ha-pitr-topology.md)·`cluster-ha.draft.yaml`. 라이브 apply·PITR 드릴 실측은 후속/M4. 비용·리전 실값 비범위 |
| 2026-11-18 | **메모리 TTL 수치 M1 고정** — short_term 핫 **14일** · episodic 핫 **24개월** · audit 핫 **12개월**; DROP 판정=`U <= now()-핫간격`; DROP 주기 **일 1회**; 담당=`aura.tasks.memory.ttl` (구현=M4) | §6.2.2·[`deploy/docs/memory-ttl-policy.md`](deploy/docs/memory-ttl-policy.md)·`check-memory-ttl.sh`. Soft-delete-only 방치 금지 |
| 2026-11-18 | **그래프 순회 한도 M1 고정** — `idx_memory_edges_out`/`in` partial(`valid_until IS NULL`); max_depth=**2** · per_hop_limit=**50** · max_nodes_total=**100** · max_edges_total=**200** · supernode_degree_cap=**64** · visited; walk 구현=M4 | §6.2.4·[`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md)·`check-memory-graph-traversal.sh` |
| 2026-11-18 | **memory_embeddings 세대 교체 절차 M1 고정** — LIST(`model_key`)+파티션 `halfvec(N)` HNSW; ATTACH→active 전환→DETACH; 생산 `AURA_EMBEDDING_*` 실값은 별도 체크 | §6.2.1·[`deploy/docs/memory-embeddings-generation.md`](deploy/docs/memory-embeddings-generation.md)·`check-memory-embeddings.sh` |
| 2026-11-18 | **short_term embed 거부 + iterative_scan/ef_search M1 고정** — DDL CHECK로 `short_term` 제외; embed Function 스킵=M2; pgvector **≥0.8**; `hnsw.iterative_scan=relaxed_order`; `hnsw.ef_search=**40**`; `max_scan_tuples=**20000**`; 앱 post-filter 금지 | §6.2.3·§6.3·[`deploy/docs/memory-embed-guard-iterative-scan.md`](deploy/docs/memory-embed-guard-iterative-scan.md)·`check-memory-embed-guard.sh` |
| 2026-11-18 | **멀티테넌트 HNSW 픽스처 PASS (L2)** — A=2000 + B=2 · `halfvec_l2` · `LIMIT 10` · ON(`relaxed_order`) B≥1 · OFF B=0; 기본=공유 `model_key`+iterative_scan. **갭:** 생산 `halfvec_cosine` 동일 왜곡은 ON 미달 관측 → cosine 재실측 또는 T1/T2 후보(스키마 미적용) | §6.2.3·[`deploy/docs/memory-hnsw-multitenant-fixture.md`](deploy/docs/memory-hnsw-multitenant-fixture.md)·`check-memory-hnsw-multitenant.sh` |
| 2026-11-18 | **활성 임베딩 M1 고정** — `AURA_EMBEDDING_MODEL=BAAI/bge-m3` · `version=1` · `dims=1024` · `model_key=BAAI/bge-m3:1` (dense only). TTL 수치는 기존 로그·`memory-ttl-policy.md` 유지 | 클러스터 TEI `bge-m3-tei` + HF model card dims=1024 · [`deploy/docs/memory-embedding-active.md`](deploy/docs/memory-embedding-active.md)·`check-memory-embedding-active.sh` |
| 2026-11-19 | **Agent 주입 계약 M2 고정** — recall `items[]`만 주입; 원문/`content_ref` 덤프 금지; 슬롯 short_term **512** · episodic **768** · long_term+semantic **768**(합 **2048**); 아이템 short **4** · `top_k` **12**; 패킹 구현=M3 | §1 #9·§6.3 · [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md)·`check-agent-inject-contract.sh` |
| 2026-11-19 | **Object Store = Garage** (S3/SigV4). 버킷 `aura-content` · … — **2026-11-28 RustFS 단독으로 대체(아래)** | V2.1 역사 · §8 |
| 2026-11-28 | **Object Store = RustFS 단독** (Apache-2.0 · S3/SigV4). Garage **AGPL 제거** — 병행 금지 · `deploy/k8s/garage` 이관 후 삭제 · mirror 후 클러스터·git·이미지 0. 버킷 `aura-content` · prefix·Secret/env 이름 불변 · Barman=`aura-pg` 비공유. 서비스 Rust 전환과 **별 트랙** | [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md) · [`deploy/docs/object-store-rustfs-migration.md`](deploy/docs/object-store-rustfs-migration.md) · `check-object-store-content-ref.sh` |
| 2026-11-28 | **랩 RustFS cutover** — 이미지 `rustfs/rustfs:1.0.3`(→ **2026-12-07 `1.0.7`**) · S3 `:9000` · region `us-east-1` · PVC `local-path` · `check-object-store-rustfs.sh` · Garage 클러스터·git 0 | [`deploy/k8s/rustfs/`](deploy/k8s/rustfs/) · `bootstrap.sh` · [`infra-version-pins.md`](deploy/docs/infra-version-pins.md) |
| 2026-11-28 | **플랫폼 서비스 Rust 전환 범위** — 브리지·Gateway·LLM Gateway·control·`svc-memory`·**`memory_capture` 포함**·agent/mcp **오케스트레이터**. Admin UI·테넌트 agent/MCP 번들은 Node/Python 유지. capture는 **성능 이득 낮음**(병목=LLM Gateway)이나 **Node 단독 잔존 방지(관리 일관성)** 로 포함. Object Store RustFS와 **별 트랙** | 캔버스 `service-rust-migration` · 아래 「플랫폼 서비스 Rust 전환」 |
| 2026-11-28 | **Rust lab cutover (Deployment)** — Gateway·LLM·control-admin·nats-rpc/task-bridge → `*:rust-local` replicas=2 · Node RS desired=0 (orbstack). Function(`memory_*`·`control-resolve`·`agent/mcp-invoke`)는 Node/Python 유지 · Rust Function 이미지 **미배선**. Pooler/PG live·S3·sqlx 본배선=후속. Object Store(**RustFS 단독**·Garage 제거)=**별 인프라 트랙** | [`deploy/docs/service-rust-strangler-lab.md`](deploy/docs/service-rust-strangler-lab.md) · 아래 「플랫폼 서비스 Rust 전환」 |
| 2026-11-28 | ~~**메모리 본구현 미완 재표기**~~ — store/embed/consolidate **스켈레톤만**이었음 → **2026-11-29 실 SQL로 승격**(아래 행·M1/M2/M4 `[x]`) | 역사 · 코드 실측 |
| 2026-11-29 | **`memory_items` 실 INSERT/UPSERT** — `withTenantTx` + `ON CONFLICT (id, memory_type, created_at)` · `content`/`content_ref` · GENERATED `content_tsv` (`store.rs` · RecordingClient; live sqlx=후속) | §6 · `check-memory-store.sh` · `services/memory/src/store.rs` |
| 2026-11-29 | **`memory_embeddings` halfvec 실 UPSERT** — Gateway 벡터 → `halfvec(N)` + `model_key` · `ON CONFLICT (item_id, model_key)` (`embed.rs` · RecordingClient; live Gateway/sqlx=후속) | §6.2.1 · `check-memory-embed.sh` · `services/memory/src/embed.rs` |
| 2026-11-29 | **consolidate 실 PG 승격 쓰기** — `soft_close`(`valid_until`) + `insert_promoted`(`supersedes_id`) · `promote_once`/`withTenantTx` · RecordingClient; live sqlx=후속 | §5 · [`memory-consolidate-promotion.md`](deploy/docs/memory-consolidate-promotion.md)·`check-memory-consolidate.sh` · `services/memory/src/promote.rs` |
| 2026-11-29 | **그래프 구축(쓰기)** — `memory_nodes` UPSERT · `memory_edges` INSERT · `valid_until` expire · 엔티티 추출 경로 (`graph.rs` · RecordingClient; live sqlx/LLM=후속). walk 한도 불변 | §1 #5 · §6.2.4 · [`memory-graph-write.md`](deploy/docs/memory-graph-write.md)·`check-memory-graph-write.sh` |
| 2026-11-29 | **`aura-control-resolve` Pooler SELECT SQL** — Rust Deployment 이미지 유지 · `pooler_select`(GUC+`source_meta`/`user_meta` · RecordingClient · Node `pooler-lookup.js` 패리티) · lab bin StubPooler | [`control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md)·`check-control-resolve-bridge.sh` · `services/control/src/pooler_select.rs` |
| 2026-12-01 | **sqlx 실배선 · PG live (resolve)** — `pg_dsn`+`sqlx_pooler` · k8s `AURA_DATABASE_*` · host=`aura-pg-pooler*` · lab StubPooler fallback · memory live=후속 | [`control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md)·`check-control-resolve-bridge.sh` · `services/control/src/{pg_dsn,sqlx_pooler}.rs` |
| 2026-12-01 | **memory live Pooler/S3** — `pg_dsn`+`SqlxClient`(store/embed/promote/graph) · k8s `aura-pg-dsn`/`aura-pg-app` · archive/object_gc `AURA_S3_*` · lab RecordingClient · `check-memory-live-pooler-s3.sh` | `services/memory/src/{pg_dsn,sqlx_client,s3_env}.rs` · `check-memory-live-pooler-s3.sh` |
| 2026-11-29 | **Gateway live SSE pump + agent→MCP E2E** — soft-skip 폐기 · invoke→tool frames→`run.completed` · `stream_pump_deferred_to_canary`=FAIL · Chat UI 선행 게이트 PASS | [`gateway-agent-invoke-e2e.md`](deploy/docs/gateway-agent-invoke-e2e.md)·`smoke-gateway-agent-invoke.sh` |
| 2026-11-29 | **createAgent → LLM Gateway(ollama) + MCP tool 스트림** — Node/Python `runTurn` · archive 재빌드 · scaffold weather/naver · lab E2E 경로 | [`agent-invoke-create-agent.md`](deploy/docs/agent-invoke-create-agent.md) · [`services/agent-invoke/`](services/agent-invoke/) |
| 2026-11-29 | **inflight `release` 본배선** — terminal stream/event + **SSE cancel Drop** → `release_once`(멱등) · live done 구독 병행 | [`gateway-inflight-release.md`](deploy/docs/gateway-inflight-release.md)·`check-gateway-inflight-release.sh` · `services/gateway/` |
| 2026-11-29 | **Chat UI prod 셸** — Settings+localStorage · active-only agent 픽커(빈 카탈로그=Send 비활성) · 비보안 HTTP `newId()` · admin-ui 스택 정렬 | [`chat-ui.md`](deploy/docs/chat-ui.md)·`check-chat-ui.sh` · [`services/chat-ui/`](services/chat-ui/) |
| 2026-12-01 | **Function live canary 창 문서** — `check-agent-invoke.sh` / `check-mcp-invoke-dual.sh` 정적 vs live 체크리스트 · **실행 범위 밖** · Pooler/S3 후속 경계 | [`service-rust-strangler-lab.md`](deploy/docs/service-rust-strangler-lab.md) |
| 2026-12-01 | **Function live canary/cutover won't-do** — Deployment cutover와 분리된 Function live **실행** 취소 · Node/Python 유지 (Eric · factory `ce1cc1e6`/`032e2d9a`) | 플랫폼 서비스 Rust 전환 Strangler 후반 |
| 2026-11-29 | **Rust orch Function won't-do** — agent/mcp Function 이미지·canary/cutover **취소** · Node/Python 유지 (factory `ba106d9e`) | 플랫폼 서비스 Rust 전환 Phase 5 |
| 2026-11-28 | **capture inline pipeline 계획** — capture **한 프로세스** 순차(extract→동기 Gateway embed→store 모듈 PG). store/embed **단독 JetStream Deployment 퇴역** 목표. 로컬 K8s **replicas=1** 고정. ARCHITECTURE §5 개정은 착수 PR | [`deploy/docs/memory-capture-inline-pipeline.md`](deploy/docs/memory-capture-inline-pipeline.md) |
| 2026-11-28 | **memory 배치 = CronJob only (one-shot)** — consolidate/TTL/archive/object_gc · UTC **일 1회** · Job이 `/aura-memory-*` 직접 실행 · **상시 Deployment/NATS 스케줄러 없음**. (초기안 publish→Deployment consumer는 철회) | [`deploy/docs/memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md) |
| 2026-11-28 | **memory 이미지 이름 확정** — 캡처 **`aura/memory-capture`** · 리콜 **`aura/memory-recall`** · 배치(consolidate/TTL/archive/object_gc+CronJob) **`aura/memory-batch`**. 캡처 이미지에 배치 핸들러 금지 | [`memory-capture-inline-pipeline.md`](deploy/docs/memory-capture-inline-pipeline.md) · [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md) |
| 2026-11-19 | **고아 content_ref GC 설계 M2 고정** — grace **90일**(`AURA_EVENTS` 정합) · prefix=`refs/` only · live PG 참조 시 스킵 · 배치 100/일 · 태스크=`aura.tasks.memory.object_gc` · 멱등 `object-gc:{tenant\|all}:{yyyy-mm-dd}` (구현=M4) | V2.2 · [`deploy/docs/object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md)·`check-object-store-orphan-gc.sh` |
| 2026-11-19 | **`svc-control` 최소 resolve API/스키마 M3 고정** — `source_meta`/`user_meta` DDL+RLS · resolve wire(`control.resolve.done`) · 1-depth cfg merge(user wins) · `secrets_ref` only · 브리지 Warm은 별 항목 | [`deploy/docs/svc-control-resolve.md`](deploy/docs/svc-control-resolve.md)·`control_meta.sql`·`check-svc-control-resolve.sh` |
| 2026-11-19 | **`aura.rpc.control.resolve` 브리지 Warm M3 고정** — subject/queue `aura-control-resolve` · **MinScale≥2** + Deployment `aura-control-resolve-rr` replicas≥2 · MQT 금지 · stub/injectable handler · live Pooler SELECT=후속 | [`deploy/docs/control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md)·`check-control-resolve-bridge.sh` · `deploy/k8s/control-resolve/` |
| 2026-11-19 | **`agent_invoke` MQT + 스트림 프레임 M3 고정** — topic `aura.tasks.agent.invoke` · Core `aura.stream.<run_id>` (`run.started`/`token`/`tool.*`/`run.completed`) · resolve/recall/mcp RPC injectable · done=`aura.events.agent.invoke.done` · V3.1 token-before-done · Gateway SSE/Fair Queue/live LLM=후속 | [`deploy/docs/agent-invoke-mqt.md`](deploy/docs/agent-invoke-mqt.md)·`check-agent-invoke.sh` · [`services/agent-invoke/`](services/agent-invoke/) |
| 2026-11-19 | **Gateway `run_id`/SSE/WS/principal M3 고정** — UUIDv7 발급 · exact `aura.stream.<run_id>` · 소유 principal만 구독 · Deployment replicas≥2 · Fair Queue/live NATS=후속 | [`deploy/docs/gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md)·`check-gateway-sse-ws.sh` · [`services/gateway/`](services/gateway/) |
| 2026-11-28 | **Gateway agent invoke lab E2E smoke** — in-cluster DNS `aura-gateway.aura.svc.cluster.local:8080` · invoke **202**/UUIDv7 · SSE authorize · **403**/404 · **port-forward 금지** · (초기 soft-skip → **2026-11-29 live SSE**로 승격) · admin-ui Chat/REPL 비채택 | [`deploy/docs/gateway-agent-invoke-e2e.md`](deploy/docs/gateway-agent-invoke-e2e.md)·`smoke-gateway-agent-invoke.sh` · `check-gateway-sse-ws.sh` |
| 2026-11-28 | **Scaffold 번들 lab 등록** — control-admin live Node(Pooler+RustFS SigV4 `presignPut`) · `register-scaffold-bundles.sh`로 4슬롯 `active` · Rust admin sqlx/S3=후속 | [`deploy/docs/tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md)·`register-scaffold-bundles.sh` · [`services/control/DESIGN.md`](services/control/DESIGN.md) |
| 2026-11-19 | **Gateway Fair Queue/RL M3 고정** — Token Bucket 10/s·burst 30·maxInflight 20 · CAS KV `quota.{tenant_id}` · 429 · 노이지 픽스처(A 기아≠B) · live NATS KV·done 구독=후속 | [`deploy/docs/gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md)·`check-gateway-fair-queue.sh` |
| 2026-11-19 | **inflight `release` + `ensureAdmitted` 우회 재확인 M3 고정** — terminal stream/event → `release`(멱등) · `agent_invoke` poison 429 · (SSE cancel·live done 구독=**2026-11-29 본배선**) | [`deploy/docs/gateway-inflight-release.md`](deploy/docs/gateway-inflight-release.md)·`check-gateway-inflight-release.sh` |
| 2026-11-19 | **`mcp_invoke` 이원화 M3 고정** — MQT `aura.tasks.mcp.invoke`/`aura_mcp_invoke`/`minReplicaCount=0` · sync `aura.rpc.mcp.tool` Warm **MinScale≥2**+`aura-mcp-invoke-rr` · PG 금지 · 외부 Streamable HTTP=후속 | [`deploy/docs/mcp-invoke-dual.md`](deploy/docs/mcp-invoke-dual.md)·`check-mcp-invoke-dual.sh` · [`services/mcp-invoke/`](services/mcp-invoke/) |
| 2026-11-19 | **외부 MCP Streamable HTTP 어댑터 M3 고정** — Spec `2025-06-18` · `tools/call` POST · JSON/SSE · cfg `transport`/`mcp_endpoint` · injectable fetch · initialize/sandbox/Egress=후속 | [`deploy/docs/mcp-streamable-http.md`](deploy/docs/mcp-streamable-http.md)·`check-mcp-streamable-http.sh` · [`services/mcp-invoke/streamable-http.js`](services/mcp-invoke/streamable-http.js) |
| 2026-11-19 | **MCP·번들 격리 수준 M3 고정** — RuntimeClass **기본=`gvisor`(`runsc`)** · 고위험=`kata` · Egress deny-default allowlist(NATS·Pooler·LLM Gateway·`aura-content`·등록 MCP·DNS) · 플랫폼 서명 vs 커스텀 차등(서명도 Egress 동일; 미서명+비샌드박스 금지). 라이브 NP/실측=후속 | §9.1 · [`deploy/docs/mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md)·`check-mcp-bundle-isolation.sh` |
| 2026-11-19 | **PG PITR 드릴 런북·게이트 M4** — restore draft `bootstrap.recovery`/`targetTime` · `check-pg-pitr-drill.sh` · smoke static | §9.6 · [`deploy/docs/pg-pitr-drill.md`](deploy/docs/pg-pitr-drill.md) |
| 2026-11-19 | **Egress 차단 검증 M3 고정** — NP deny-default + allow(NATS·Pooler·LLM Gateway·object-store·DNS·MCP proxy) · RuntimeClass 매니페스트 · 오프라인 `evaluate-egress` + `egress-allowlist` 스모크. CNI FQDN 라이브 프로브=후속 | §9.1 · [`deploy/docs/egress-block-verify.md`](deploy/docs/egress-block-verify.md)·`check-egress-block-verify.sh` · `deploy/k8s/sandbox-egress/` |
| 2026-11-19 | **memory consolidate 유형 승격 규칙 M4 고정** — 허용 `short_term`→`episodic`→`long_term`/`semantic` · `similarity_only` 금지 · soft_close+insert_promoted · recurrence `evidence_count`≥3 · MQT `aura.tasks.memory.consolidate` | §5 · [`deploy/docs/memory-consolidate-promotion.md`](deploy/docs/memory-consolidate-promotion.md)·`check-memory-consolidate.sh` · `services/memory/src/promote.rs` |
| 2026-11-19 | **recall graph 방어적 1–2홉 M4 고정** — visited · per_hop_limit=50 · supernode_degree_cap=64 · 유효 predicate · out+in · RRF graph 분기; 슈퍼노드 픽스처=후속 | §6.2.4 · [`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md)·`check-memory-graph-traversal.sh` · `services/memory/src/graph_walk.rs`(2026-12-23 Rust 이식) |
| 2026-11-19 | **memory TTL 월 파티션 DROP M4** — short_term 14d / audit 12mo DROP · episodic needs_archive · `aura.tasks.memory.ttl` MQT · Soft-delete-only 금지 | §6.2.2·[`deploy/docs/memory-ttl-drop.md`](deploy/docs/memory-ttl-drop.md)·`check-memory-ttl.sh` · `services/memory/src/handlers.rs` |
| 2026-11-19 | **memory archive Parquet M4** — cold episodic → `aura-content` `archive/episodic/…` Put → DETACH/DROP · `aura.events.memory.archived` · Put 전 DROP 금지 | §6.2.2·§8·[`deploy/docs/memory-archive.md`](deploy/docs/memory-archive.md)·`check-memory-archive.sh` · `services/memory/src/handlers.rs` |
| 2026-11-19 | **memory object_gc M4** — refs/ · grace 90d · batch 100 · live content_ref skip · DeleteObject · 멱등 `object-gc:{tenant}:{yyyy-mm-dd}` | §8·[`deploy/docs/memory-object-gc.md`](deploy/docs/memory-object-gc.md)·`check-object-store-orphan-gc.sh` · `services/memory/src/handlers.rs` |
| 2026-11-19 | **Object Store 버킷/경로 M4 봉인** — 앱=`aura-content` **단일 버킷** · prefix `refs/`·`archive/`·`bundles/` 공유(번들 스토어 포함) · 용도별 버킷 비채택 · Barman=`aura-pg` 비공유 · `object_gc`=`refs/` only | §8 · [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md)·`check-object-store-content-ref.sh` |
| 2026-11-19 | **PG PITR 드릴 #1(lab)** — measured RPO≈3.2s · RTO≈3.1s → 예산 **RPO ≤ 5m · RTO ≤ 1h 확정**(lab≠prod scale; CNPG/Barman 재드릴=M5) | §9.6 · [`deploy/docs/pg-pitr-drill.md`](deploy/docs/pg-pitr-drill.md)·`check-pg-pitr-drill.sh` |
| 2026-11-19 | **슈퍼노드 픽스처 M4 고정** — hub_degree=**500** ≫ cap(64/50) · ON: candidates≤50·truncated·LIMIT≤50·wall&lt;2s · OFF=500 · walk 폭증 없음 | §6.2.4·[`deploy/docs/memory-graph-supernode-fixture.md`](deploy/docs/memory-graph-supernode-fixture.md)·`check-memory-graph-supernode.sh` · `services/memory/src/graph_walk.rs`(2026-12-23 Rust 재작성) |
| 2026-11-19 | **memory TTL 월 파티션 DROP M4 고정** — short_term 14d / audit 12mo **DROP RESTRICT** · episodic 24mo cold=`needs_archive`(archive 후 DROP) · Soft-delete-only 금지 · MQT `aura.tasks.memory.ttl` / `aura_memory_ttl` · scale-to-zero | §6.2.2 · [`deploy/docs/memory-ttl-drop.md`](deploy/docs/memory-ttl-drop.md)·`check-memory-ttl.sh` · `services/memory/src/handlers.rs` · `deploy/k8s/memory-ttl/` |
| 2026-11-19 | **LLM Gateway 최소 M3 고정** — `POST /v1/chat/completions` · Function 클라이언트 provider blocklist · tenant RL · circuit · usage/cost 로그 · Deployment `aura-llm-gateway` replicas≥2. Fallback/과금 대시보드=M5 · live provider=후속 | §9.4 · [`deploy/docs/llm-gateway.md`](deploy/docs/llm-gateway.md)·`check-llm-gateway.sh` · [`services/llm-gateway/`](services/llm-gateway/) |
| 2026-11-19 | **LLM Gateway Fallback + 테넌트 과금 대시보드 M5 고정** — `providers[]` 순서 Fallback · `fallbackModels` · `aura.attempts` · `GET /v1/billing/usage` 집계 · `renderBillingDashboard` · live provider 키 CI 비필수 | §9.4 · [`deploy/docs/llm-gateway-fallback-billing.md`](deploy/docs/llm-gateway-fallback-billing.md)·`check-llm-gateway-fallback-billing.sh` · [`services/llm-gateway/`](services/llm-gateway/) |
| 2026-11-27 | **LLM Gateway 콘텐츠 라우터 M5.1** — `model: aura-auto` 휴리스틱 `simple\|medium\|complex` · ConfigMap `routing.tiers` · `X-Aura-Route-Pin` 하향 금지 · `aura.route` · 가용성 Fallback과 축 분리 · 학습형/cascade=Non-goal | §9.4 · [`deploy/docs/llm-gateway-router.md`](deploy/docs/llm-gateway-router.md)·`check-llm-gateway-router.sh` · [`services/llm-gateway/`](services/llm-gateway/) |
| 2026-11-27 | **GHCR 제품 이미지 GHA** — `latest` + `sha-<short>` · tagged **최근 3** · gateway/llm/bridges/control-admin/admin-ui · (랩 `:local` 유지는 2026-12-07 컷오버로 종료) | [`deploy/docs/ghcr-images.md`](deploy/docs/ghcr-images.md)·`check-ghcr-images.sh` · [`.github/workflows/images.yml`](.github/workflows/images.yml) |
| 2026-12-07 | **GHCR 핀 · tenant_cd** — 매니페스트 `ghcr.io/.../aura-*:sha-*` + `ghcr-pull` · `apply-ghcr-pin.sh` · DinD `:local`는 비상 전용. Actions `deploy.yml` dispatch는 아래 행으로 대체 | [`deploy/docs/ghcr-images.md`](deploy/docs/ghcr-images.md)·`check-tenant-cd.sh` · [`.factory/cd.yaml`](.factory/cd.yaml) |
| 2026-12-07 | **tenant_cd 호스트 적용** — GitHub-hosted runner는 랩 클러스터에 못 들어감. `.factory/cd.yaml` `driver: host` · `script: deploy/scripts/apply-ghcr-pin.sh`. `workflow:`/`deploy.yml` 없음. 호스트 kubectl로 핀 + 롤아웃/`/healthz` | [`deploy/docs/ghcr-images.md`](deploy/docs/ghcr-images.md)·`check-tenant-cd.sh` · [`.factory/cd.yaml`](.factory/cd.yaml) |
| 2026-12-07 | **GHCR multi-arch** — 제품 이미지 11종 `linux/amd64`+`linux/arm64` · 네이티브 러너 digest push → `imagetools create` 매니페스트 · QEMU 없음 | [`deploy/docs/ghcr-images.md`](deploy/docs/ghcr-images.md)·`check-ghcr-images.sh` · [`.github/workflows/images.yml`](.github/workflows/images.yml) |
| 2026-11-19 | **고위험 테넌트 전용 RuntimeClass/노드풀 M5 고정** — `risk_tier=high`→`kata`+`aura.sandbox/pool=kata` label/taint/`scheduling` · standard=`gvisor` · Kata 풀 점유 금지 · 오프라인 placement selftest. live pool provision=후속 | §9.1 · [`deploy/docs/high-risk-tenant-nodepool.md`](deploy/docs/high-risk-tenant-nodepool.md)·`check-high-risk-tenant-nodepool.sh` · `deploy/k8s/sandbox-egress/` |
| 2026-11-19 | **DLQ Replay 운영 도구+런북 M5 고정** — Term envelope `src`/`echo` · dry-run/confirm · max_batch=20 · `aura.dlq.*` 거부 · Advisory/자동 루프 비채택 · live NATS CI 비필수 | §3.2·§9.7 · [`deploy/docs/dlq-replay.md`](deploy/docs/dlq-replay.md)·`check-dlq-replay.sh` · `dlq-replay.sh` · [`services/ops/dlq-replay/`](services/ops/dlq-replay/) |
| 2026-11-19 | **정기 PG 복구 훈련 캘린더 M5 고정** — cadence **quarterly≥1** · soft due_by=분기 말월 1일 UTC · 스택변경 follow-up **≤14일** · mode `cluster` 선호/`lab` 허용 · UI·자동 apply 비채택 · lab-1=2026-Q4 시드 | §9.6 · [`deploy/docs/pg-pitr-drill-calendar.md`](deploy/docs/pg-pitr-drill-calendar.md)·`check-pg-pitr-drill-calendar.sh` · [`services/ops/pitr-drill/calendar.js`](services/ops/pitr-drill/calendar.js) |
| 2026-11-19 | **NATS mTLS + 시크릿 마스킹/TTL 캐시 M3 고정** — overlay `tls { verify: true }` · `maskSecrets` · `createSecretsCache` TTL≤60s · `aura.events.control.secrets.rotated` 무효화 · live cert 클러스터 CI 필수 아님 | §9.2 · [`deploy/docs/nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md)·`check-nats-mtls-secrets.sh` · `deploy/k8s/nats-mtls/` · [`services/control/`](services/control/) |
| 2026-11-19 | **OTel (Function·NATS·PG) + 시크릿 마스킹 검증 M4** — `aura.tenant_id`/`session_id`/`run_id` 필수 · attribute 허용 목록 · `maskSecrets` 재사용 · DSN/`db.query.parameter.*` 금지 · Collector live=후속 | §9.2 · [`deploy/docs/otel-function-nats-pg.md`](deploy/docs/otel-function-nats-pg.md)·`check-otel-function-nats-pg.sh` · [`services/otel/`](services/otel/) |
| 2026-11-19 | **compliance.erase 초안 M4** — ~~KMS=**OpenBao Transit**~~(2026-12-28 철회) · kid `tenant:…:vN` / `tenant:…:user:…:vN` · shred→cache invalidate→PG redact→`refs/` Delete · 복호 가능 ciphertext 부재 · pending 24h · live OpenBao=후속 | §9.3 · [`deploy/docs/compliance-erase.md`](deploy/docs/compliance-erase.md)·`check-compliance-erase.sh` · [`services/compliance/`](services/compliance/) · `deploy/k8s/compliance-erase/` |
| 2026-11-19 | **`aura.rpc.control.resolve` 브리지 M3 고정** — Core RR `aura-control-resolve-rr` **replicas≥2** · Warm `MinScale≥2` · queue-group `aura-control-resolve` · Rust Deployment · Pooler SELECT=후속 | [`deploy/docs/control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md)·`check-control-resolve-bridge.sh` · [`services/control/`](services/control/) |
| 2026-11-19 | **`agent_checkpoints` 예외 테이블 DDL M3 고정** — 이름=`agent_checkpoints` · FORCE RLS · UNIQUE(tenant,run,seq) · kind turn/tool/final · state JSONB+`content_ref`(256KB+) · writer=`agent_invoke` only · Pooler+`set_config` · writer/resume=후속 | §1 #10·§6.1.2 · [`deploy/docs/agent-checkpoints.md`](deploy/docs/agent-checkpoints.md)·`agent_checkpoints.sql`·`check-agent-checkpoints.sh` |
| 2026-11-19 | **M3.5 Agent/MCP 본구현 (Node 먼저)** — `runTurn`=`createAgent`(LangChain.js) · Package=`node-builder`+**archive**(literal 폐기) · LLM=`assertFunctionLlmEgress`+Gateway client · `tools/list` 계약 · live NATS RR/stream · mcp-rr Node 워커 · `agent_checkpoints` writer/resume · **후속** python-env(M3.6)·rust-env PoC | [`deploy/docs/agent-invoke-create-agent.md`](deploy/docs/agent-invoke-create-agent.md) · [`deploy/docs/mcp-tools-list.md`](deploy/docs/mcp-tools-list.md) · [`deploy/docs/fission-node-archive.md`](deploy/docs/fission-node-archive.md) · [`deploy/docs/multi-env-followup.md`](deploy/docs/multi-env-followup.md) |
| 2026-11-20 | **M3.6 python-env 병행** — Node agent/MCP 유지 · `source_meta.runtime` 권위+메시지 스탬프 · 동일 NATS subject · task-bridge+rpc runtime→Function · `aura-python-async|sync` · `services/*/nodejs|python` · 브리지 deps 이미지 · custom-env 후속 | [`deploy/docs/multi-env-followup.md`](deploy/docs/multi-env-followup.md) · [`deploy/docs/nats-task-bridge.md`](deploy/docs/nats-task-bridge.md) · [`deploy/docs/fission-python-archive.md`](deploy/docs/fission-python-archive.md) |
| 2026-11-21 | **M3.6 후속 fastapi-env** — `aura-python-*` → `python-fastapi-env:1.35.0`+builder · `async def main(request)` · async Function concurrency(당시 `4` → **2026-12-07 완화 `2`**) · archive 유지 | [`deploy/docs/multi-env-followup.md`](deploy/docs/multi-env-followup.md) · [`deploy/docs/fission-python-archive.md`](deploy/docs/fission-python-archive.md) · `check-python-env-parity.sh` |
| 2026-11-22 | **공유 `agent_invoke` + cfg별 에이전트** — 조회 키 유지 · `cfg.system_prompt`/`model`/`tools` allowlist/`sub_agents` 참조 · 같은 `run_id` 깊이 2 · 스트림 `agent` · payload 스펙 거부 · 번들 factory는 GetObject 슬라이스 | §1 #18 · [`deploy/docs/agent-invoke-create-agent.md`](deploy/docs/agent-invoke-create-agent.md) · [`services/agent-invoke/DESIGN.md`](services/agent-invoke/DESIGN.md) |
| 2026-11-22 | **MCP 코드·cfg 선별** — 제3자 HTTP는 Function 안 Streamable HTTP · 서명 번들은 `factory(cfg, secrets_ref)` · 없으면 `mcp_backend_missing` · 미서명은 `bundle_untrusted` · Router/agent 직접 HTTP 없음 | §1 #12 · [`services/mcp-invoke/DESIGN.md`](services/mcp-invoke/DESIGN.md) · [`deploy/docs/mcp-invoke-dual.md`](deploy/docs/mcp-invoke-dual.md) |
| 2026-11-23 | **번들 GetObject + Pod LRU** — `aura-content`만 · 키=`checksum` · 값은 검증 바이트 · activate는 캐시 없음 · agent `module.path:attr` factory · `aura:createAgent`는 GetObject 스킵 · **RustFS 단독** StatefulSet(현재 `1.0.7`) · CI는 이름 게이트만 · (Garage 매니페스트·`check-object-store-garage`는 2026-11-28 제거) | §8 · [`services/object-store/DESIGN.md`](services/object-store/DESIGN.md) · `check-object-store-rustfs.sh` · [`deploy/k8s/rustfs/`](deploy/k8s/rustfs/) |
| 2026-11-20 | **관리 UI 1차 MVP (ops-only) M6 고정** — Admin UI→`svc-control` HTTP→Pooler/**RustFS** · 런타임 resolve는 NATS 유지 · `source_meta` 콘텐츠 불변·`status`만 `pending→active`/`active→retired` · activate 시 **서버 object-store sha256** · Tenant picker=`DISTINCT`∪`AURA_ADMIN_TENANT_IDS`∪UUID 입력 · `control_audit` append-only · resolve Pooler SELECT 동슬라이스 · tenants/ACL·과금 SPA·Chat UI 비범위 | §2·§6.1 · [`deploy/docs/admin-ui-mvp.md`](deploy/docs/admin-ui-mvp.md)·`check-admin-ui-mvp.sh` · [`services/control/`](services/control/) · [`services/admin-ui/`](services/admin-ui/) |
| 2026-11-20 | **Admin UI React 재설계 M6.1** — Vite+React+TS+Tailwind+shadcn · TanStack Query+Zustand+RHF/Zod · 전수 인벤토리 · PG=SoR · KV=`quota.*`는 Gateway만 · Phase2=control-admin HTTP→`aura.rpc.gateway.quota` · `GET /v1/audit` · Audit 화면 | §2·§6.1 · [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md)·`check-admin-ui.sh` · [`services/admin-ui/`](services/admin-ui/) |
| 2026-11-25 | **Admin UI quota 한도 수정 = 이번 범위 밖** — Phase 2 UI는 **조회+리셋만**(KV 카운터 · Gateway RR). `rate/burst/maxInflight` 등 **한도 수정**은 PG `tenant_plan`(후보) SoR + Gateway 재로드 후속. OIDC/SSO 제외 유지 · Tenant alias=`tenant_meta` DDL 방향 | [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) · 아래 M6.2 후보 |
| 2026-12-05 | **live `aura.rpc.gateway.quota`** — control-admin `quotaRpc`→rpc-bridge→Gateway `POST /rpc` peek/reset · MemoryKv(lab) · JetStream KV 후속 · 한도 수정 UI 비범위 | §3.3 · [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) · [`deploy/docs/gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md) · `check-gateway-quota-rpc.sh` |
| 2026-11-25 | **`AURA_ADMIN_TENANT_IDS` 제거** — picker=`tenant_meta` ∪ `DISTINCT source_meta` ∪ UI UUID. env CSV seed 폐기 | [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) · `control-admin` Deployment |
| 2026-11-25 | **`source_meta.function` 분리** — custom Router 이름 ≠ zip `entrypoint` · CHECK runtime 필드 · resolve top-level `function` · Admin Bundles UI 분기 | §1 #11 · §6.1.1 · [`deploy/sql/control_meta.sql`](deploy/sql/control_meta.sql) · [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) |
| 2026-11-25 | **Tenant bundle scaffold + Download** — 로컬 소스→Bundles 업로드 · Sources `GET …/bundle` 패치 보조 · Admin **Download scaffold**(SoT=`scaffolds/` 정적 미러) | [`deploy/docs/tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md) · [`scaffolds/`](scaffolds/) |
| 2026-11-25 | **Tenant allowed packages** — 공유 Function deps allowlist 문서 · 테넌트 `requirements.txt` 설치 비채택 · 핀 SoT=`package.json`/`requirements.txt` | [`scaffolds/ALLOWED_PACKAGES.md`](scaffolds/ALLOWED_PACKAGES.md) |
| 2026-11-25 | **Python allowlist Node 패리티** — agent=`langchain`/`langchain-core`/`nats-py`/`psycopg[binary]` · mcp=`nats-py`(PG 금지) · scaffold 미러 | [`scaffolds/ALLOWED_PACKAGES.md`](scaffolds/ALLOWED_PACKAGES.md) · `services/*/python/requirements.txt` |
| 2026-11-25 | **Tenant multi-file zip** — RustFS `aura-content` 객체=소스 zip · `entrypoint` 모듈 · zip 내 상대 require/import · 단일 파일 하위호환 · `node_modules` 금지 | §1 #11 · [`deploy/docs/tenant-bundle-multifile.md`](deploy/docs/tenant-bundle-multifile.md) · `bundle-zip` |
| 2026-11-26 | **MCP scaffold 이원화** — nodejs=`naver_search`(시크릿) · python=`weather`(Open-Meteo·키 없음) · **httpx 미도입**(mcp allowlist/핀 확대 보류 · stdlib) · mock 오프라인 selftest | [`deploy/docs/tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md) · `scaffolds/mcp-*` |
| 2026-11-26 | **온디맨드 memory tool = 갭** — inject(턴 시작 recall 요약) ≠ Agent tool. 유형 드릴/`item_id` 상세는 미구현. 후보=플랫폼 tool→`aura.rpc.memory.recall`\|`memory.get` · **MCP PG SELECT 금지** | §6.3 · [`agent-inject-contract.md`](deploy/docs/agent-inject-contract.md) · 아래 미결정 |
| 2026-11-29 | **외부 RAG MCP 다수 옵트인** — 엔진 설치=테넌트/업스트림 · Aura=`external_rags/<name>/{docs,install,register}` 카탈로그 + MCP 등록·egress 교집합 · recall 비대체 · `apply-product`/`deploy/k8s`에 RAG 엔진 금지 | §1 #9·#12 · [`deploy/docs/external-rag-mcp.md`](deploy/docs/external-rag-mcp.md) · [`external_rags/`](external_rags/) |
| 2026-11-29 | **Chat UI 제품 SPA** — Gateway `invoke`+SSE 네이티브 · `services/chat-ui` · admin-ui nginx `/chat/`+`/agent/` bake · Admin Chat 탭 비채택 · agent/version 픽커 · **live SSE 게이트 PASS** · prod 셸(Settings) | §1 #13 · [`deploy/docs/chat-ui.md`](deploy/docs/chat-ui.md) · `check-chat-ui.sh` |
| 2026-11-26 | **Agent scaffold = 동일 2-tool agent** — nodejs≡python · `cfg.tools`=`naver_search`+`weather` · MCP 인라인 금지 · `_mcp_tool`/ctx.`mcpTool` mock selftest | [`tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md) · `scaffolds/agent-*` |
| 2026-11-27 | **Opik = LLM Agent 관측 후보** — **self-hosted / self-service (in-cluster K8s)** · Comet Cloud SaaS 비채택(현 시점) · OTLP sink · `services/otel`(attribute allowlist)과 **분리** · 스팬 출처 후보=LLM Gateway/`agent_invoke` · Collector live·마일스톤 배정=후속 | §9.2 · 아래 미결정 |
| 2026-12-02 | **sync RPC 상한 스케일** — Core queue-group 브리지 **in-flight** → KEDA **`metrics-api`** · `min≥2` · Prometheus 불필요 · mcp sync Function은 poolmgr(축 분리) | §3.3·§4.2 · [`services/nats-rpc-bridge/DESIGN.md`](services/nats-rpc-bridge/DESIGN.md) · `check-nats-rpc-bridge-scale.sh` |
| 2026-12-02 | **LLM Gateway 후속(LiteLLM 대비 흡수)** — (1) **response exact-match cache**(Redis 등 · 동일 요청 재호출 절감) · (2) **테넌트 하드 $ budget**+duration reset(관측→차단). semantic cache·LiteLLM 교체·MCP/A2A 게이트웨이 흡수=비채택 | §9.4 · M5 잔여 · [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md) |
| 2026-12-02 | **LLM 추론 런타임 스케일(방향)** — vLLM · SGLang · ollama 등 **대기 요청수**(waiting/queued)를 KEDA가 보고 스케일. CPU-only·JetStream lag 비채택. 가중치 서빙 제품화는 범위 밖 유지 · 랩/인접 추론 Deployment 시 이 패턴 | §9.4 · 아래 미결정 · 「범위 밖」주석 |
| 2026-12-22 | **compliance.erase 범위 확정·구현** — 개인정보 파기 ≠ 사용자 탈퇴 ≠ 테넌트 해지 · erase는 계정·에이전트·MCP를 지우거나 이전하지 않고 잔여로 보고 · 남으면 `partial` · 근거는 DB 승인 행(NATS는 깨우기) · 저장 암호화 전까지 직접 삭제(2026-11-19 초안의 OpenBao 선행 단계 대체 · 2026-12-28 직접 삭제로 확정) | §9.3 · [`deploy/docs/compliance-erase.md`](deploy/docs/compliance-erase.md) · [`deploy/docs/offboarding.md`](deploy/docs/offboarding.md) |
| 2026-12-22 | **compliance.erase 리뷰 반영** — 승인은 등록만, 삭제는 전부 작업자(시크릿 포함 · `delete` 전용 RBAC) · 계획 유효 24시간 ≠ 삭제 유예 24시간 + 취소 · 기준 시각은 저장 시각이 아닌 **요청 시각**(UUIDv7) · 행 단위 보호 · 메시지 소유는 subject별 필드만 · 작업 결과와 잔여 검증 분리 | §9.3 · [`deploy/docs/compliance-erase.md`](deploy/docs/compliance-erase.md) |
| 2026-12-23 | **샌드박스 기준 변경** — 번들은 내부 직원만 올린다는 전제로 gVisor 필수를 빼고 K8s 권한 축소 + `default` 전체 Egress deny-default + 정적 분석 + 외부 주소 등록제(승인은 후속) · 외부 고객이 올리기 전에 재검토 | [`mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md) |
| 2026-12-28 | **OpenBao · 키 파기 폐기** — 저장 암호화는 인프라 계층(PG·RustFS·JetStream 볼륨 · etcd · 백업) · 파기는 원본 직접 삭제 + 잔여 검증 · 백업은 보관 기간 고정 + 분리된 파기 기록으로 복구 뒤 재파기 · 2026-11-19 OpenBao Transit 결정 철회 · 테넌트 단위 봉투 암호화는 외부 고객이 키 통제를 요구할 때만 검토 | §9.3 · [`compliance-erase.md`](deploy/docs/compliance-erase.md) · [`object-store-content-ref.md`](deploy/docs/object-store-content-ref.md) · [`backup-restore.md`](deploy/docs/backup-restore.md) |
| 2026-12-28 | **복구 뒤 재파기 설계 확정** — 파기 기록은 클러스터 밖 S3 전용 버킷에 추가만 · 식별자=`subject_hash` 대조 · 백업 30일 · 파기 기록 90일 · 원래 `request_id`·`approved_at`·`execute_after`로 재실행 | §9.3 · [`compliance-erase.md`](deploy/docs/compliance-erase.md) «백업 복구 뒤 재파기» |
| 2026-12-28 | **볼륨 저장 암호화 = NPU 77번 서버 LUKS2** — 외부 공개용 NPU 77번 서버를 새로 설치할 때 K3s 설치 전에 적용 · 개발 서버에는 적용하지 않음 · K3s 데이터 디렉터리 전체(`/var/lib/rancher/k3s`)를 LUKS2로 암호화해 `local-path` 볼륨(PostgreSQL · RustFS · NATS JetStream) · etcd · etcd 암호화 키를 함께 보호 · OS 새로 설치 시 디스크 전체 LUKS2도 허용 · 제품 YAML 무변경 · K3s는 암호화 볼륨 마운트 뒤에만 시작 · K3s `--secrets-encryption` 함께 사용 · 재부팅 자동 해제=TPM2(`systemd-cryptenroll`) · TPM2가 없으면 다른 서버의 Tang(Clevis) 또는 수동 해제 · 키 파일을 같은 서버 평문 디스크에 두지 않음 · 복구 키(`--recovery-key`)와 LUKS 헤더 백업은 서버 밖 비밀번호 관리자에 보관(저장소·티켓·메신저 금지) · 자동 해제 실패 시 복구 키로 해제 · 볼륨을 열 수 없으면 `age` 백업으로 새 환경에 복구 · 디스크 암호화·키 보관=human · 적용 뒤 암호화 볼륨 · 세 저장소 동작 · 재부팅 뒤 복구 · etcd 암호화 · 백업 `age` 암호화 확인=TA · `deploy/SETUP.md` 적용·확인 절차는 설치 때 실제 서버 구성에 맞춰 작성 · 서버 번호는 2026-12-30에 67번에서 77번으로 정정 | §9.3 · [`deploy/SETUP.md`](deploy/SETUP.md) «전제» · 위 «외부 공개(추후)» |
| 2026-12-29 | **백업 · 파기 기록 저장소 = Cloudflare R2** — 버킷과 토큰을 따로 둠 · R2는 버킷 정책이 없고 읽기·쓰기 토큰에 삭제 권한이 포함되므로 파기 기록의 삭제·덮어쓰기는 보관 기간(90일)과 같은 bucket lock으로 차단 | §9.3 · [`compliance-erase.md`](deploy/docs/compliance-erase.md) «파기 기록 버킷» |
| 2026-12-30 | **파기 범위 밖 사본 처리 확정** — 파기가 범위 밖 사본을 따로 지우거나 검사하지 않음 · 로그·트레이스는 회전·만료 · 외부 제공자는 운영자 수동 요청 · 번들 내부는 소유자 고지 · `not_checked`는 유지하고 처리 방식을 결과에 함께 표시 | §9.3 · [`compliance-erase.md`](deploy/docs/compliance-erase.md) «확인하지 않는 범위» |
| 2026-12-30 | **Chat Suggestions 재개 — 새 대화 시작 화면만** — 12-07·08 won't-do를 뒤집음 · 이름·목표 기반 규칙 문구 + 소유자 직접 편집(`config.chat_starter`) · 지시사항·아이콘은 근거로 쓰지 않음 · LLM 생성 없음 · 추천 질문은 입력창에만 채움 · 후속 질문 추천은 계속 범위 밖 | [`chat-ui.md`](deploy/docs/chat-ui.md) «새 대화 시작 화면» · [`chat-self-service.md`](deploy/docs/chat-self-service.md) · 아래 Chat UI UX |
| 2026-12-30 | **NPU 서버 번호 정정** — 외부 공개·볼륨 저장 암호화 대상은 NPU 67번이 아니라 **NPU 77번**. NPU는 76번·77번 2대. 방식·키 보관·적용 주체·연기는 2026-12-28 결정 그대로. 76번 설치·암호화는 이번 정정에서 지정하지 않음 | 위 «외부 공개(추후)» · 티켓 `9e434532` |
| 2026-12-30 | **볼륨 저장 암호화 처리량 기준** — 암호화 전후에 디스크와 DB 처리량을 잰다 · 허용은 약 5% 속도 저하 · 그보다 더 떨어지면 적용을 진행하지 않고 다시 결정 | 위 «외부 공개(추후)» · 티켓 `9e434532` |
| (M0) | async 콜드 p95 기입 | M0 잔여 |

---

## M0 — Fission 부트스트랩 (async MQT + sync RPC 이원화)

**목표**: Fission·KEDA·NATS를 올리고, ARCHITECTURE §4 두 계급이 **분리 배포**로 스모크된다. 프레임워크 재선택 스파이크가 아니다.

**작업**

- [x] K8s에 NATS JetStream, KEDA, Fission 설치 (`deploy/SETUP.md` · `deploy/scripts/install-runtime.sh`)
- [x] 스트림 `AURA_TASKS` / `AURA_EVENTS` / **`AURA_DLQ`** 사전 생성 (`deploy/scripts/ensure-streams.sh` · `smoke-streams.sh`)
- [x] **분리 배포**: async MQT Function(scale-to-zero 가능)과 sync Warm Function(`aura.rpc.*`, minReplicas≥2)을 **별 매니페스트/별 ScaledObject**로 둔다 — 동일 Deployment에 0과 ≥2를 섞지 않음 (`deploy/dev/k8s/async-smoke` · `deploy/dev/k8s/sync-smoke` · `check-split-deploy.sh`; **dev smoke**, 제품은 `deploy/k8s/`)
- [x] **Async**: 샘플 Function + MQT — `aura.tasks.smoke` → echo → `resptopic` / `errortopic` (`deploy/dev/k8s/async-smoke/echo.js` · `smoke-async-mqt.sh`)
- [x] **Async poison**: 파싱 불가/고의 실패 → 유한 재시도 + **`errortopic` 잔존** (`smoke-async-poison.sh`; `AURA_DLQ` 택일은 `1632b9ee`)
- [x] **Sync**: 샘플 RPC — `aura.rpc.smoke`, **`minReplicas >= 2`**, JetStream MQT·lag scaler **미연결** (`aura-rpc-smoke-rr` · `smoke-sync-rpc.sh`)
- [x] pull consumer·RPC queue-group·DLQ subject·분리 배포 이름 문서화 (`deploy/SETUP.md`)
- [x] (권장) PG + Pooler 스모크 계획 — 본문은 M1 ([`deploy/docs/pg-pooler-smoke-plan.md`](deploy/docs/pg-pooler-smoke-plan.md))
- [x] **DLQ 적재 경로 확정**(아래 유의사항) → 결정 로그 1행 · `smoke-dlq-term.sh`

**구현 유의사항 (착수 시 확인)**

1. **Sync RPC Executor** — Fission 기본 `poolmgr`는 HTTP specialize 전까지 NATS에 안 붙는다. `aura.rpc.*`(V0.1·V0.2)는 기동 즉시 Core queue-group subscribe가 필요하므로 **`newdeploy`(minScale ≥ 2)** 또는 ARCHITECTURE §4.3의 **동일 이미지 명시 Deployment**로 띄운다. poolmgr+scale-to-zero로 sync를 검증하지 않는다.
2. **MaxDeliver → `AURA_DLQ`는 JetStream 자동 이관이 아님** — 초과 시 재전달만 중단되고 `$JS.EVENT.ADVISORY…`가 난다. **택일 확정(①):** 함수/미들웨어가 마지막 delivery에서 payload를 `AURA_DLQ`로 복사한 뒤 `Term()`/`Ack`로 원본 격리. ② Advisory 구독기는 **비채택**(WorkQueue에서 MaxDeliver 후 payload 유실·별도 구독기).
3. **결정 로그 (2026-11-17, V0.3 격리):** MQT `maxRetries` 소진 → **`errorTopic` 잔존** + consumer `MaxDeliver=5`(`ensure-async-consumer.sh`)로 무한 재시도 차단을 입증. `AURA_DLQ` 적재는 본 슬라이스 범위 밖(병행·비충돌).
4. **결정 로그 (2026-11-17, DLQ 적재 ①):** MaxDeliver 초과 격리 = **handler Term 경로** — 마지막 delivery에서 `aura.dlq.>` publish 후 Term. 증거 `smoke-dlq-term.sh` (전용 filter `aura.tasks.dlq_term_smoke`; MQT/`errorTopic` 비침범). Fission MQT 미들웨어 이식은 후속.
5. **결정 로그 (2026-11-17, V0.2 sync):** Core RR 응답자는 Fission node-env가 아닌 **명시 Deployment `aura-rpc-smoke-rr`**(nats-box `nats reply -q`, replicas≥2). Function `aura-rpc-smoke` newdeploy는 Warm Pool 분리 불변용.

**검증 체크리스트 (권고 반영)**

| # | 검증 | 합격 |
|---|------|------|
| V0.1 | async MQT와 sync Warm Function **분리 배포** | 매니페스트/네임스페이스 라벨로 구분; sync에 JetStream ScaledObject 없음 |
| V0.2 | sync **No Responders 방지** | Warm 상태에서 RR 성공; sync를 0으로 내리면 즉시 실패(회귀) |
| V0.3 | MaxDeliver 초과 격리 | 워커 무한 재시도 없음; `errortopic` 잔존 (`smoke-async-poison.sh` PASS) |
| V0.4 | `AURA_DLQ` 적재 경로 | **① Term** 확정; `smoke-dlq-term.sh` PASS; Advisory(②)·JS 자동 이관 금지 |

**성공 기준 — async (MQT)**

1. JetStream 메시지 1건 → Function 논리 처리(at-least-once; 멱등 키 범위 명시)
2. `resptopic` / `errortopic` envelope
3. lag 스케일 아웃 관측
4. idle 시 **replica 0**
5. 재시작 후 durable로 미처리 재개
6. **콜드 p95 < 15s** 측정·기입 (async 전용; 대화 체감 정본 아님)
7. V0.3 합격

**성공 기준 — sync (Core RR)**

1. 요청자 → `aura.rpc.smoke` → 응답 (No Responders 없음) — V0.2
2. 응답자 replica 0 → 즉시 No Responders 회귀
3. `minReplicas >= 2`에서 1파드 종료 시 RR 유지
4. **Warm Pool 단일 홉 p95** 및 (가능하면) 연쇄 목표 **p95 < 1~2s** 측정·결정 로그 기입
5. V0.1 합격(분리 배포)

**완료 시**: 위 체크·수치를 채우고 AGENTS Status를 M0 완료로 갱신.

---

## M1 — `svc-memory` + PG 메모리 스키마

**목표**: [ARCHITECTURE.md](ARCHITECTURE.md) §6 DDL(유형/월 파티션 + 방안 B 임베딩)을 적용하고, `svc-memory` store가 Pooler 경유로 쓴다.

**작업**

- [x] BM25 구현체 결정 → 결정 로그 기입 (`tsvector`+`ts_rank`; ParadeDB M1 비채택)
- [x] **CloudNativePG `Pooler`** Transaction Pooling 설치 매니페스트; 앱 DSN = pooler only → 결정 로그에 제품명 기입 (`deploy/k8s/pg-pooler` · `install-pg-pooler.sh` · `check-pg-pooler.sh`; V1.1 RLS 실측=`92cccf21`)
- [x] **통합 테스트**: Pooler + `SELECT set_config('app.tenant_id', $1, true)` + RLS — 커넥션 재사용 후 타 테넌트 행 미노출 (`rls-smoke-fixture.sql` · `smoke-pg-pooler.sh`)
- [x] PG **Multi-AZ / PITR** 토폴로지 + RPO/RTO 초안 (recall Read Replica 계획) — [`deploy/docs/pg-ha-pitr-topology.md`](deploy/docs/pg-ha-pitr-topology.md)
- [x] `memory_items` **LIST(memory_type)** + short_term/episodic **월 RANGE** 파티션 + RLS (`deploy/sql/memory_items.sql` · `check-memory-items.sh` · `smoke-memory-items.sh`)
- [x] `memory_audit` **월 RANGE** 파티션 + RLS (`deploy/sql/memory_audit.sql` · `check-memory-audit.sh` · `smoke-memory-audit.sh`) — **정정 2026-12-22:** DDL까지 완료 · 기록 코드 없음 = [실구현·배선 잔여](#실구현배선-잔여-2026-12-22-코드-대조)
- [x] **short_term 만료 정리 정책** 문서화: 핫 일수·월 파티션 DROP 주기·담당 태스크(`aura.tasks.memory.ttl`) — [`deploy/docs/memory-ttl-policy.md`](deploy/docs/memory-ttl-policy.md) · `check-memory-ttl.sh`
- [x] `memory_nodes` / `memory_edges` 마이그레이션 + RLS (`deploy/sql/memory_nodes_edges.sql` · `check-memory-nodes-edges.sh` · `smoke-memory-nodes-edges.sh`)
- [x] edges **`idx_memory_edges_out` / `idx_memory_edges_in`** (partial `valid_until IS NULL`); 순회 한도 DESIGN(§6.2.4) — [`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md) · `check-memory-graph-traversal.sh`
- [x] **`memory_embeddings` 차원/파티션 DDL 확정**: LIST(`model_key`) + 파티션별 `halfvec(N)` HNSW; **모델 세대 교체**(새 파티션 ATTACH → 전환 → 구형 DETACH) 절차를 DESIGN/런북에 고정 — [`deploy/docs/memory-embeddings-generation.md`](deploy/docs/memory-embeddings-generation.md) · `check-memory-embeddings.sh` · `smoke-memory-embeddings.sh` (fixture만; 생산 dims=별도 체크)
- [x] **short_term embed 거부** 가드; pgvector **≥ 0.8**; `ef_search` / `iterative_scan` DESIGN — [`deploy/docs/memory-embed-guard-iterative-scan.md`](deploy/docs/memory-embed-guard-iterative-scan.md) · `check-memory-embed-guard.sh` · `smoke-memory-embed-guard.sh`
- [x] **멀티테넌트 HNSW 픽스처**: 대형 A + 소형 B — ON≥1 / OFF 대조 회귀; 실패 시 T1/T2 — [`deploy/docs/memory-hnsw-multitenant-fixture.md`](deploy/docs/memory-hnsw-multitenant-fixture.md) · `check-memory-hnsw-multitenant.sh` · `smoke-memory-hnsw-multitenant.sh`
- [x] 활성 `AURA_EMBEDDING_MODEL` / `version` / `dims` → 결정 로그 (TTL 수치는 `memory-ttl-policy.md` 고정) — [`deploy/docs/memory-embedding-active.md`](deploy/docs/memory-embedding-active.md) · `check-memory-embedding-active.sh` (`BAAI/bge-m3` · `1` · `1024`)
- [x] `services/memory/DESIGN.md` + store Deployment **스켈레톤** — 매 트랜잭션 `set_config(..., true)` (`services/memory/` · `deploy/k8s/memory-store/` · `check-memory-store.sh`) · **실 DDL INSERT 아님**
- [x] **`memory_items` 실 INSERT/UPSERT** — `withTenantTx` + `ON CONFLICT (id, memory_type, created_at)` · `content`/`content_ref` · GENERATED `content_tsv` (`services/memory/src/store.rs` · RecordingClient; live sqlx DSN=후속)
- [x] (스모크) 무차원 HNSW 실패; short_term→embed 거부 (`smoke-memory-embed-guard.sh`; live 또는 `SMOKE_MEMORY_EMBED_GUARD_STATIC=1`)

**검증 체크리스트 (권고 반영)**

| # | 검증 | 합격 |
|---|------|------|
| V1.1 | CNPG Pooler transaction pooling + RLS `set_config(..., true)` | 풀 재사용 후 테넌트 오염 없음; `set_config(..., false)` 경로 없음 |
| V1.2 | 임베딩 세대 교체 DDL | 제2 `model_key` 파티션 추가·HNSW·전환·DETACH 문서/스크립트 존재(실측 또는 dry-run) |
| V1.3 | items/audit 파티션 + short_term 만료 정책 | 비파티션 힙 없음; DROP/TTL 정책이 DESIGN에 수치와 함께 명시 |

**성공 기준**

- `svc-memory` 외 쓰기 거부; store 멱등 INSERT/UPSERT(`store.rs`); short_term 비-임베딩.
- V1.1–V1.3 합격 (DDL·정책·픽스처).
- **소형 테넌트 B recall ≥1** (iterative_scan); 앱 post-filter 없음.

---

## M2 — capture + embed + recall (+ Object Store 계약)

**목표**: capture → store/embed → recall hybrid. **256KB/`content_ref` Object Store 제품·GC**를 이 단계에서 확정한다(M3 직전으로 미루지 않음).

**작업**

- [x] `memory_capture` Deployment (JetStream · inline pipeline) → `aura.events.memory.capture.done` (`services/memory/DESIGN.md` · `deploy/k8s/memory-capture/` · `check-memory-capture.sh`)
- [x] embed Deployment (JetStream) **스켈레톤** — **short_term 스킵**; Gateway `POST /v1/embeddings` + dims 가드 (`services/memory/embed/` · `deploy/k8s/memory-embed/` · `check-memory-embed.sh`) · **`memory_embeddings` UPSERT 아님**
- [x] **capture inline pipeline** — in-process extract→embed→store · store/embed Deployment 퇴역 · 이미지=`aura/memory-capture`·`aura/memory-recall`·`aura/memory-batch` · agent publish · CronJob — [`deploy/docs/memory-capture-inline-pipeline.md`](deploy/docs/memory-capture-inline-pipeline.md) · [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md)
- [x] **임베딩 PG 적재** — Gateway 벡터(`embedding[]`) → `memory_embeddings` `halfvec(N)` + `model_key` 실 UPSERT/멱등 (`services/memory/src/embed.rs` · RecordingClient; live Gateway HTTP/sqlx=후속) — **2026-12-22 호출 경로 완료**([`memory-embedding.md`](deploy/docs/memory-embedding.md))
- [x] **recall RPC Function** 별도 배포: `minReplicas >= 2`, Core queue-group, MQT 없음 (`services/memory/recall/` · `deploy/k8s/memory-recall/` · `check-memory-recall.sh`)
- [x] recall: short_term=최근순; 나머지 hybrid RRF (+ graph walk M4); iterative_scan + tenant WHERE (`services/memory/recall/` · `check-memory-recall.sh`) — **읽기 경로** (시드 데이터는 픽스처/수동) — **정정 2026-12-22:** Rust recall은 short_term+BM25+vector · graph 분기 = M4 walk(2026-12-23 이식)
- [x] Agent 주입 계약(프롬프트 슬롯·토큰 예산) — [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md) · `check-agent-inject-contract.sh` (패킹 구현=M3)
- [x] **Object Store 제품 확정** → **RustFS 단독**(Garage 제거) · [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md) · [`object-store-rustfs-migration.md`](deploy/docs/object-store-rustfs-migration.md) · `check-object-store-content-ref.sh`
- [x] **고아 객체 GC 설계**: 이벤트/메모리 TTL(예: 90일) 후 미참조 `content_ref` 삭제 배치·멱등 키 — [`deploy/docs/object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md) · `check-object-store-orphan-gc.sh` (구현=M4)

**검증 체크리스트**

| # | 검증 | 합격 |
|---|------|------|
| V2.1 | Object Store 제품·버킷/경로 | 결정 로그 **RustFS 단독**(Garage 제거); `aura-content`+`tenants/{tenant_id}/…`; 256KB 초과=`content_ref`만; `check-object-store-content-ref.sh` PASS |
| V2.2 | 90일(또는 정책일) 고아 GC 설계 | DESIGN/doc에 GC 쿼리/태스크·안전장치(참조 존재 시 스킵); `check-object-store-orphan-gc.sh` PASS |
| V2.3 | Agent 주입 슬롯·토큰 예산 | ARCHITECTURE §6.3 + doc에 2048/512/768/768·short=4·top_k=12; `check-agent-inject-contract.sh` PASS |

**성공 기준**

- capture DB 쓰기 없음; recall에 JetStream ScaledObject 없음; 유형별 예산 동작.
- V2.1–V2.3 합격 (V2.1–V2.3=고정).

---

## M3 — `agent_invoke` / `mcp_invoke` + 스트림 + Fair Queue + 샌드박스

**목표**: Agent 턴 + **`aura.stream.*` 토큰 스트리밍** + **테넌트 Rate Limit** + 외부/커스텀 MCP **Egress/샌드박스** 정의·검증.

**작업**

- [x] `svc-control` 최소 resolve API/스키마 (`source_meta`/`user_meta`) — [`deploy/docs/svc-control-resolve.md`](deploy/docs/svc-control-resolve.md) · `control_meta.sql` · `check-svc-control-resolve.sh`
- [x] `agent_invoke` MQT — recall/mcp/resolve RPC + **`aura.stream.<run_id>` 토큰/툴 프레임** 설계·구현 — [`deploy/docs/agent-invoke-mqt.md`](deploy/docs/agent-invoke-mqt.md) · [`services/agent-invoke/`](services/agent-invoke/) · `deploy/k8s/agent-invoke/` · `check-agent-invoke.sh`
- [x] Gateway: `run_id` 발급; SSE/WS 브리지 + principal 인가 — [`deploy/docs/gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md) · [`services/gateway/`](services/gateway/) · `deploy/k8s/gateway/` · `check-gateway-sse-ws.sh`
- [x] Gateway lab E2E smoke (invoke→authorize→403; in-cluster DNS; **live SSE pump** · soft-skip FAIL) — [`deploy/docs/gateway-agent-invoke-e2e.md`](deploy/docs/gateway-agent-invoke-e2e.md) · `smoke-gateway-agent-invoke.sh` (live provider·CNI FQDN=후속)
- [x] Gateway: **테넌트별 Rate Limiting** — Token Bucket + max_inflight(§2.2); NATS KV; 429; 노이지 픽스처 — [`deploy/docs/gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md) · `services/gateway/src/rate_limit.rs` · `check-gateway-fair-queue.sh` (10/s·burst30·inflight20)
- [x] done/error/SSE cancel 시 inflight 감산; 우회 시 `agent_invoke` 재확인 — [`deploy/docs/gateway-inflight-release.md`](deploy/docs/gateway-inflight-release.md) · `ensureAdmitted` · `check-gateway-inflight-release.sh`
- [x] 프레임 계약 확정: `run.started` / `token` / `tool.*` / `run.completed` + events done — [`deploy/docs/agent-invoke-mqt.md`](deploy/docs/agent-invoke-mqt.md) · `check-agent-invoke.sh`
- [x] **LLM 토큰 스트리밍 본배선**(2026-12-15 · 위 목표의 LLM 구간) — LLM Gateway `stream:true` SSE(Fallback=첫 조각 전까지) · Gateway client `onDelta`/`on_delta` · `GatewayChatModel` 스트리밍 · agent `messages` 모드 토큰 프레임 — [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md) · `check-llm-gateway.sh` · `check-agent-invoke.sh`
- [x] `mcp_invoke` **이원화**: task(MQT) + rpc(`aura.rpc.mcp.tool`, minReplicas ≥ 2) — [`deploy/docs/mcp-invoke-dual.md`](deploy/docs/mcp-invoke-dual.md) · [`services/mcp-invoke/`](services/mcp-invoke/) · `deploy/k8s/mcp-invoke/` · `deploy/k8s/mcp-invoke-rpc/` · `check-mcp-invoke-dual.sh`
- [x] `aura.rpc.control.resolve` 브리지 minReplicas ≥ 2 — [`deploy/docs/control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md) · [`services/control/`](services/control/) · `deploy/k8s/control-resolve/` · `check-control-resolve-bridge.sh`
- [x] 체크포인트 예외 테이블 DDL (§6) — [`deploy/docs/agent-checkpoints.md`](deploy/docs/agent-checkpoints.md) · `agent_checkpoints.sql` · `check-agent-checkpoints.sh` (writer/resume=후속)
- [x] 외부 MCP Streamable HTTP 어댑터 — [`deploy/docs/mcp-streamable-http.md`](deploy/docs/mcp-streamable-http.md) · [`services/mcp-invoke/streamable-http.js`](services/mcp-invoke/streamable-http.js) · `check-mcp-streamable-http.sh`
- [x] **외부/커스텀 MCP·번들 격리 수준 정의(문서+정책)**: Egress deny-default allowlist; gVisor(`runsc`) 기본 · Kata 고위험 RuntimeClass; 플랫폼 서명 vs 커스텀 차등 — [`deploy/docs/mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md) · `check-mcp-bundle-isolation.sh`
- [x] **Egress 차단 검증**: 샌드박스에서 LLM Gateway·NATS·Pooler·허용 MCP 호스트 외 연결 실패 — [`deploy/docs/egress-block-verify.md`](deploy/docs/egress-block-verify.md) · `deploy/k8s/sandbox-egress/` · `check-egress-block-verify.sh` · `evaluate-egress.selftest.js` · `egress-allowlist.selftest.js` — **정정 2026-12-22:** 오프라인 시뮬레이션까지 완료 · 적용 파드 0개 = [실구현·배선 잔여](#실구현배선-잔여-2026-12-22-코드-대조)
- [x] **LLM Gateway** 최소 + Function Egress는 Gateway만 — [`deploy/docs/llm-gateway.md`](deploy/docs/llm-gateway.md) · [`services/llm-gateway/`](services/llm-gateway/) · `deploy/k8s/llm-gateway/` · `check-llm-gateway.sh` (Fallback/과금 → [`llm-gateway-fallback-billing.md`](deploy/docs/llm-gateway-fallback-billing.md))
- [x] **NATS mTLS** + 시크릿 마스킹/TTL 캐시 무효화 — [`deploy/docs/nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md) · [`services/control/`](services/control/) (`secrets-mask.js` · `secrets-cache.js` · `nats-tls.js`) · `deploy/k8s/nats-mtls/` · `check-nats-mtls-secrets.sh` (live cert apply=운영) — **정정 2026-12-22:** overlay·Rust 헬퍼까지 완료 · 서비스는 평문 연결 · `secrets-cache.js`/`nats-tls.js` 현재 없음 = [실구현·배선 잔여](#실구현배선-잔여-2026-12-22-코드-대조)
- [-] (선택 F1) 테넌트 subject 샤딩 — SLO 미달 시만 (미실시·SLO 게이트 미발화)

**검증 체크리스트 (권고 반영)**

| # | 검증 | 합격 |
|---|------|------|
| V3.1 | `aura.stream.*` 토큰 스트리밍 | 첫 `token`/`tool.started`가 done **이전**; Core(비-JetStream) |
| V3.2 | 테넌트별 Rate Limiting | A 폭주 시 B 기아 없음; 쿼터 없는 publish 경로 없음 |
| V3.3 | 커스텀/외부 MCP Egress·샌드박스 | 정책([`mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md))+`gvisor` 결정 로그 + 스모크([`egress-block-verify.md`](deploy/docs/egress-block-verify.md)·`check-egress-block-verify.sh` PASS=비허용 `egress_denied`) |

**성공 기준**

- 번들/시크릿 plaintext invoke 없음; Agent→MCP는 NATS RR만.
- agent MQT는 0 가능, sync RPC는 0 불가.
- V3.1–V3.3 합격; LLM 직접 호출·시크릿 평문 로그 없음.

---

## M3.5 — Agent/MCP 본구현 (Node `createAgent` → 이후 multi-env)

**목표**: `invokeOnce` 셸 유지 하에 **`runTurn` = LangChain.js `createAgent`**, MCP **`tools/list`+실경로**, live NATS·checkpoints writer/resume. Package는 **archive**. 이후 `python-env`/`rust-env`.

**작업**

- [x] 결정·문서 — archive 패키징 · `createAgent`+LLM egress · `tools/list` · PG 게이트(`memory_*` 금지·`agent_checkpoints`만) — [`deploy/docs/fission-node-archive.md`](deploy/docs/fission-node-archive.md) · [`deploy/docs/agent-invoke-create-agent.md`](deploy/docs/agent-invoke-create-agent.md) · [`deploy/docs/mcp-tools-list.md`](deploy/docs/mcp-tools-list.md)
- [x] Phase A — `createAgent` runTurn + Gateway egress 강제 TDD · MCP `tools/list` 스켈레톤 · archive Package + `check-*.sh` 개정
- [x] Phase B — live NATS helpers(`nats-deps.js`) · `aura-mcp-invoke-rr` nats-box→Node queue-group 워커(`rpc-worker.js`)
- [x] Phase C — `agent_checkpoints` writer/resume · MCP factory 실경로 + list/call + Streamable HTTP — **정정 2026-12-22:** Node 코드까지 완료 · 배포에 DSN 없음·Python 없음 = [실구현·배선 잔여](#실구현배선-잔여-2026-12-22-코드-대조)
- [x] M3.6 — python-env **병행** (Node 유지·동일 subject·resolve `runtime`·task/rpc 브리지) — 아래 §M3.6
- [x] 공유 Function + cfg별 에이전트 — `system_prompt`·툴 allowlist·서브에이전트 깊이 2 · 스트림 `agent` (§1 #18)
- [x] MCP 코드·cfg 선별 — HTTP / 서명 factory / `mcp_backend_missing` (§1 #12)
- [x] 번들 GetObject + Pod LRU — `aura-content` · agent/mcp 기본 `loadBundle` · **RustFS 단독** (`deploy/k8s/rustfs/` · `rustfs/rustfs:1.0.7`) · `check-object-store-rustfs.sh` ([`services/object-store/DESIGN.md`](services/object-store/DESIGN.md))
- [x] createAgent → **LLM Gateway(ollama lab)** + MCP tool 스트림(Node/Python 패리티 · archive 재빌드)
- [~] (후속) — `rust-env` 핫패스 PoC · `custom-env`
- [x] **BYO Agent 표준 프로토콜 어댑터 = A2A v1.0 (P1 outbound + P2 sub_agents)** — `entrypoint=aura:a2a` + `cfg.a2a_endpoint` · 공유 `agent_invoke`(nodejs/python) JSON-RPC 클라이언트 · A2A 이벤트→`aura.stream` AG-UI · cancel→`CancelTask` · `cfg.sub_agents`로 원격 A2A 에이전트 조합 · `svc-control` 등록 마커 (§1 #21 · [`agent-a2a.md`](deploy/docs/agent-a2a.md)). **비범위:** 브리지 handler · BYO sidecar 기본 · LLM Gateway에 A2A/MCP 흡수 · AG-UI를 BYO 백엔드 표준으로 오인(AG-UI=Gateway↔Chat)
- [x] A2A 후속 — Admin UI `aura:a2a` 프리셋 · Agent Card 디스커버리 · 턴 간 `contextId` 연속성(INPUT_REQUIRED 재개) · 인증 헤더(`secrets_ref`) · lab 라이브 스모크
- [~] A2A P3 (미결정) — Gateway inbound A2A 서버(Agent Card 발행 · `SendStreamingMessage`→Fair Queue→`aura.tasks.agent.invoke`) · `verify_principal`·가시성 ACL 선행 · **2026-12-23 Eric 보류**

**성공 기준**

- Function→공급자 직접 호출 없음(`assertFunctionLlmEgress`).
- MQT connector ≠ Function 언어; archive 배포; RPC MinScale≥2 / MQT min=0 유지.
- `tools/list`로 스키마 수집 후 Agent 툴 바인딩 가능; checkpoints INSERT는 `agent_invoke`+Pooler만.
- 같은 `agent_invoke`가 cfg마다 다른 `system_prompt`·allowlist로 `createAgent`를 호출하고, 서브에이전트는 깊이 2에서 멈춘다.

---

## M3.6 — agent/MCP python-env 병행 (동일 NATS subject)

**목표**: Node agent/MCP 제품 경로 유지 + Python Function/Environment 병행. `source_meta.runtime` 권위 · 메시지 스탬프 · task/rpc 브리지 라우팅.

**작업**

- [x] 계약·문서 — Environment 런타임×계급 · task-bridge · `source_meta.runtime` · `services/*/nodejs|python`
- [x] `aura-python-async|sync` · apply allowlist · Python archive/Function
- [x] resolve/Gateway stamp · rpc/task bridge `runtime`→Function · 브리지 deps 이미지
- [x] 패리티 check (`check-python-env-parity.sh`)
- [x] fastapi-env 전환 — `python-fastapi-env:1.35.0` · `handler.main(request)` · async `concurrency:2` (Untap mitigation)
- [~] (후속) custom-env Function 슬롯 · rust-env PoC

**성공 기준**

- 동일 subject로 `runtime=nodejs|python` invoke; 메시지 단독 언어 선택 없음.
- agent/mcp 언어별 MQT 이중 구독 없음; task-bridge는 handler 미포함.
- Node 회귀 smoke + Python 패리티 selftest 합격.
- Python Environment가 `python-fastapi-env:1.35.0`이며 async Function concurrency=2.

---

## M4 — consolidate / graph / TTL·아카이브 / 관측

**목표**: 승격·graph·**파티션 TTL/콜드 아카이브**·OTel.

**작업**

- [x] `aura.tasks.memory.consolidate` — 유형 승격 **규칙·CronJob 스켈레톤** ([`deploy/docs/memory-consolidate-promotion.md`](deploy/docs/memory-consolidate-promotion.md) · `check-memory-consolidate.sh` · `services/memory/src/promote.rs`)
- [x] consolidate **실 PG 승격 쓰기** — soft_close + `insert_promoted` (`promote_once` · RecordingClient; live sqlx=후속)
- [x] recall graph **방어적** 1–2홉 **읽기(walk)**: visited, per_hop_limit, supernode_degree_cap, 유효 predicate, out+in ([`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md) · `check-memory-graph-traversal.sh` · `services/memory/src/graph_walk.rs`) — **Rust 이식 2026-12-23**: 홉당 쿼리 1회(out/in 각 `LIMIT`) · 이웃 item은 BM25와 같은 범위 · RRF weight 0.5 · `payload.graph` 통계 · **랩 검증**: 임시 DB+실제 Pooler(`tests/graph_live.rs`)
- [x] **그래프 구축(쓰기)** — `memory_nodes` / `memory_edges` INSERT·유효기간·엔티티 추출 경로 ([`deploy/docs/memory-graph-write.md`](deploy/docs/memory-graph-write.md) · `check-memory-graph-write.sh` · `services/memory/src/graph.rs`; RecordingClient; live sqlx=후속)
- [x] 슈퍼노드 픽스처: 허브 1노드에 엣지 ≫ cap → 쿼리 시간/반환 상한 준수(폭발 없음) ([`deploy/docs/memory-graph-supernode-fixture.md`](deploy/docs/memory-graph-supernode-fixture.md) · `check-memory-graph-supernode.sh` · `services/memory/src/graph_walk.rs` `supernode_*` 테스트) — **재작성 2026-12-23**(Rust walk 이식)
- [x] `aura.tasks.memory.ttl` — 만료 short_term/episodic/audit **월 파티션 DROP** — [`deploy/docs/memory-ttl-drop.md`](deploy/docs/memory-ttl-drop.md) · `services/memory/src/ttl.rs` · `deploy/k8s/memory-ttl/` · `check-memory-ttl.sh` (episodic cold=`needs_archive` until archive) · **실구현 2026-12-22**(카탈로그 기반 판정 · `lock_timeout` · 이벤트 발행 · `AURA_TTL_DRY_RUN`) · **보강 2026-12-22**(실제 부모·스키마·OID 확인 · 잠금 뒤 재검증 · 잘못된 dry-run 값 거부 · recall 14일 필터) · **랩 검증**: 임시 DB+실제 Pooler에서 DROP·재실행·이벤트 발행 확인(`smoke-memory-lifecycle.sh`). **제품 DB 미실행** — 랩 CronJob은 아직 구현 전 이미지(`sha-bfda542`)
- [x] `aura.tasks.memory.archive` — 콜드 episodic → Object Storage Parquet → DROP + `aura.events.memory.archived` ([`deploy/docs/memory-archive.md`](deploy/docs/memory-archive.md) · `services/memory/src/archive.rs` · `check-memory-archive.sh`) — **실구현 2026-12-22**(테넌트별 파일 · 다시 읽어 대조 · 행 해시와 S3 객체가 그대로일 때만 DROP · 복원 비교 `smoke-memory-archive-restore.sh` · `refs/` 참조 이전 · erase가 파일에서 본인 행 제거 · recall 24개월 필터 · `AURA_ARCHIVE_DRY_RUN`) · 잔여: 아카이브 파일 보존 기한 결정 · PG 복원 도구
- [x] `aura.tasks.memory.object_gc` — 유예 90일 미참조 `content_ref` 삭제 ([`object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md) · [`memory-object-gc.md`](deploy/docs/memory-object-gc.md) · `check-object-store-orphan-gc.sh` · `services/memory/src/object_gc.rs`) · **실구현 2026-12-22**(`crates/aura-s3` · PG 참조 확인 + 테넌트 GUC 검증 · 삭제 100/테넌트/일 · `AURA_OBJECT_GC_DRY_RUN`) · 첨부 소유자 기록 `control_attachments` · **보강 2026-12-22**(삭제 대기 상태 + 참조 가드 트리거 · `If-Match` 삭제 · 하루 한도 실행 합산 · RLS 정책 확인 — [`content-object-lifecycle.md`](deploy/docs/content-object-lifecycle.md)) · **랩 검증**: 임시 DB+실제 Pooler+랩 RustFS 별도 버킷에서 고아 삭제·참조 보존·재실행·소유자 기록, GC 바이너리 이벤트 발행(버킷은 임시 RustFS). **`aura-content` 실삭제 미실행**
- [x] **memory 배치 CronJob only** — consolidate/TTL/archive/object_gc · UTC 일 1회 **one-shot** · 상시 Deployment 없음 · 이미지 **`aura/memory-batch`** — [`deploy/docs/memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md)
- [x] object store 버킷/경로 계약(번들 스토어와 공유 가능) → 결정 로그 ([`object-store-content-ref.md`](deploy/docs/object-store-content-ref.md) · `check-object-store-content-ref.sh`)
- [x] OTel (Function·NATS·PG) + 시크릿 마스킹 검증 — [`deploy/docs/otel-function-nats-pg.md`](deploy/docs/otel-function-nats-pg.md) · `check-otel-function-nats-pg.sh` · [`services/otel/`](services/otel/) — **정정 2026-12-22:** allowlist·스팬 빌더까지 완료 · 서비스 호출 없음 = [실구현·배선 잔여](#실구현배선-잔여-2026-12-22-코드-대조)
- [x] `aura.tasks.compliance.erase` — 개인정보 파기 ([`compliance-erase.md`](deploy/docs/compliance-erase.md) · `check-compliance-erase.sh` · [`services/compliance/`](services/compliance/) · `services/control/erasures.js`) — **실구현 2026-12-22**: 관리자 계획→승인→24시간 유예(취소) · PG/`refs/`/JetStream/개인 시크릿 삭제 · 2회 실행 뒤 잔여 검증(보존/미삭제/확인 불가 구분) · 남으면 `.partial` · 작업 이력·이벤트 재발행(`job_runs` · TTL/GC 공용) · **랩 검증**: 임시 DB+실제 Pooler, 일회용 네임스페이스에 실제 이미지·K8s 시크릿·JetStream(10만 메시지) 배포. **제품 DB 미실행** · 키 파기=폐기(2026-12-28) · 계정·자산 정리=[탈퇴·해지](#탈퇴해지)
- [x] PG 복구 드릴 1회(PITR) — RPO/RTO 실측 ([`deploy/docs/pg-pitr-drill.md`](deploy/docs/pg-pitr-drill.md) · `check-pg-pitr-drill.sh` · `services/ops/pitr-drill/` · lab-1 RPO≈3.2s · RTO≈3.1s → 예산 ≤5m/≤1h 확정; CNPG/Barman 스케일 재드릴=M5)

**성공 기준**

- consolidate 없이 `memory_type` 자동 변경 없음.
- TTL 후 해당 월 파티션 부재; Soft-delete-only로 핫 HNSW 행이 누적되지 않음.
- 아카이브 후 PG에 콜드 episodic 없고 object store에 Parquet 존재(스모크).
- 그래프 확장 depth≤2, 노드/엣지 상한·visited 준수; 슈퍼노드 픽스처에서 타임아웃/폭증 없음.
- erase 후 해당 유저/테넌트 핫 데이터·복호 가능 ciphertext 부재(스모크). 남은 개인정보가 있으면 완료로 표시되지 않음.
- 트레이스에 tenant/session/run id; 시크릿 평문 없음.

---

## M5 — 엔터프라이즈 경화 (P2 잔여)

**목표**: §9 잔여 — LLM Gateway Fallback/과금 고도화(+ **response cache** · **하드 $ budget**), 테넌트별 Pod 격리 정책, erase 운영화, Account 이전 단계.

**작업**

- [x] LLM Gateway Fallback 모델 + 테넌트 과금 대시보드 — [`deploy/docs/llm-gateway-fallback-billing.md`](deploy/docs/llm-gateway-fallback-billing.md) · `check-llm-gateway-fallback-billing.sh` · [`services/llm-gateway/`](services/llm-gateway/)
- [x] LLM Gateway 콘텐츠 라우터(휴리스틱) — [`deploy/docs/llm-gateway-router.md`](deploy/docs/llm-gateway-router.md) · `check-llm-gateway-router.sh` · `src/router.rs` · `aura-auto` + `X-Aura-Route-Pin`
- [x] LLM Gateway **response exact-match cache** — 요청 해시 키 · process-local TTL 300s(lab/CI) · multi-replica preferred=NATS KV · hit 시 공급자 미호출 · `aura.cache` 표식 · semantic cache 비채택 · [`deploy/docs/llm-gateway-cache.md`](deploy/docs/llm-gateway-cache.md) · `check-llm-gateway-cache.sh`
- [x] LLM Gateway **테넌트 하드 $ budget** — `max_budget`+`budget_duration` · 초과 시 차단(**402** `budget_exceeded`; rate limit은 429) · usage 집계와 동일 SoR 축 · 플랜/Admin 한도 UI는 후속 — [`deploy/docs/llm-gateway-budget.md`](deploy/docs/llm-gateway-budget.md) · `check-llm-gateway-budget.sh` · `src/budget.rs`
- [x] 고위험 테넌트 전용 RuntimeClass/노드풀 정책 — [`deploy/docs/high-risk-tenant-nodepool.md`](deploy/docs/high-risk-tenant-nodepool.md) · `check-high-risk-tenant-nodepool.sh` · `deploy/k8s/sandbox-egress/runtimeclass-kata.yaml` · `services/sandbox-egress/high-risk-placement.js`
- [x] DLQ Replay 운영 도구 + 런북 — [`deploy/docs/dlq-replay.md`](deploy/docs/dlq-replay.md) · `check-dlq-replay.sh` · `dlq-replay.sh` · [`services/ops/dlq-replay/`](services/ops/dlq-replay/)
- [x] 정기 PG 복구 훈련 캘린더 — [`deploy/docs/pg-pitr-drill-calendar.md`](deploy/docs/pg-pitr-drill-calendar.md) · `check-pg-pitr-drill-calendar.sh` · [`services/ops/pitr-drill/calendar.js`](services/ops/pitr-drill/calendar.js) (분기≥1 · 스택변경≤14일 · lab-1이 2026-Q4 시드)
- [~] (출시 후 후보) NATS Account 격리 설계 착수 — eric 연기 (2026-11-19)
- [-] **Opik (LLM Agent 관측)** — **Phoenix로 대체**(2026-12-23) → 아래 «Agent 관측 (Phoenix + DeepEval)»

---

## 후속. Nopsy 공유 crate 소비

**목표**: Nopsy M10이 추출한 `nopsy-guardrail`·`nopsy-cache`를 LLM Gateway가 가져다 쓰고, 라우팅은 `nopsy-common` trait을 Aura가 구현한다. `aura only`·`aura + nopsy`에서 가드레일·캐시·2단 라우팅을 켠다. 계약은 [ARCHITECTURE.md](ARCHITECTURE.md) §1 #23 · §9.4. Nopsy 추출 일정은 Nopsy `ROADMAP.md` M10.

- [x] **문서 반영** — §9.4·DESIGN·이 절. **Verify**: 프로파일 주인 표가 ARCHITECTURE §9.4와 같다(2027-01-01 반영).
- [x] **홉 계약 고정** — Vault 소유, 캐시 프로파일 `aura`, Fallback과 2단, 키·카탈로그, git `rev`, Valkey L2. **Verify**: §9.4가 Aura Vault 왕복, 프로파일 `aura`, Fallback 뒤 현재 URL, Secret·`GET /v1/models`, `rev` 핀, Aura Valkey를 적는다(2027-01-01).
- [x] **아키텍트 검토 반영** — 캐시 전부, `4xx` 비폴백, `nopsy-route` 비소비, embeddings 홉, 매핑 없으면 `403`, 홉 ML은 Aura만. **Verify**: §9.4가 해석된 모델 키·`tool_calls` 저장·`4xx` 비폴백·trait 직접 구현·embeddings·`403`을 적는다(2027-01-01).
- [x] **Nopsy crate 추출 대기** — Nopsy M10.2~10.5가 끝나기 전에는 Aura가 git 의존을 붙이지 않는다. **Verify**: Nopsy `cargo test -p nopsy-guardrail`·`nopsy-cache`·`nopsy-route --features health`·`--workspace` 통과(2027-01-01).
- [x] **어댑터와 의존** — JSON 본문을 `CanonicalRequest`로 바꾸고, git `rev`/tag 핀을 추가한다. 로컬 `[patch]`는 gitignore `.cargo/config.toml` 또는 `--config`만. `llm-gateway` 이미지 빌드에 nopsy fetch를 넣는다. **Verify**: `cargo test -p aura-llm-gateway`. 핀은 추출 crate가 있는 `64b9939`이고 lockfile은 git source다. `[patch]` 없이 `cargo metadata --locked`·`cargo test -p aura-llm-gateway --locked`·`docker build -f services/llm-gateway/Dockerfile`가 그 `rev`를 fetch한다(2027-01-01).
- [x] **`aura only`** — `nopsy-guardrail`·`nopsy-cache` 프로파일 `aura`를 켜고, 라우팅 trait은 Aura가 구현한다. cache·`aura-auto` 체크는 유지. Fallback은 `408`·`429` 외 `4xx`를 다음 공급자로 넘기지 않게 고치고 `check-llm-gateway-fallback-billing.sh`를 그 기대에 맞춘다. cache 게이트의 소스 grep은 crate 소비 이름에 맞게 갱신하되 동작 Verify는 유지. **Verify**: `cargo test -p aura-llm-gateway` · `check-llm-gateway.sh` · `check-llm-gateway-fallback-billing.sh` · `check-llm-gateway-router.sh` · `check-llm-gateway-cache.sh` PASS(2027-01-01). `aura only`는 `nopsy-guardrail` `validate_images`로 원격 이미지 URL을 거절하고 Chat 첨부 10장·5 MiB는 통과한다. `providers.json` `allowed_image_hosts`를 생략하면 원격 URL은 `403`이다.
- [x] **`aura + nopsy`** — 테넌트별 Nopsy VirtualKey Secret(요청마다 파일을 다시 읽음), 매핑 없으면 `403`, `allowed_models` 실제 이름, `GET /v1/models`, `vault_roundtrip: false`, `Cache-Control: no-store`, chat·embeddings. Aura가 Vault 왕복·ML·캐시. Nopsy `4xx`는 외부 API로 폴백하지 않음. llm-gateway는 현재 전용 egress NP가 없어 Nopsy Service로 나갈 수 있다. **Verify**: Mock Nopsy 왕복에서 캐시 hit 시 Nopsy 미호출, VirtualKey·`no-store`, PII 복원·캐시 우회, Nopsy `400`/`401`/`403`이 OpenAI로 넘어가지 않음, Nopsy `408`/`429`/`503`은 OpenAI로 폴백, VirtualKey 없는 chat은 Nopsy가 `401`, Aura 2단은 Nopsy Service URL만 고름. `kubectl kustomize deploy/k8s/llm-gateway`에 `AURA_NOPSY_KEYS_FILE`·`aura-llm-nopsy-keys`(2027-01-01). 형제 `../nopsy`가 있으면 `check-llm-gateway-nopsy-hop.sh`가 실제 `nopsy-gateway`에서 토큰 `401`·`no-store` `BYPASS`·남은 PII chat·embeddings `400`·Nopsy 2단 풀·`aura-auto` 홉의 실제 모델 이름·가상 모델 제외·가상 모델 홉 `400`·홉 이미지 5장 `too_many_images`·`stream: true` 홉의 VirtualKey·`no-store`를 확인한다. embeddings 홉은 VirtualKey·`no-store`를 보내고 Nopsy `GET /v1/models` `401`을 `502`로 바꾸지 않는다. hop-only chat 본문은 Nopsy JSON 64 MiB. hop-only 원격 이미지 URL은 Aura `403` `image_host_not_allowed`이며 Nopsy를 부르지 않는다.

범위 밖: 게이트웨이 바이너리 통합, 쿼터 공유, Aura `$` 예산을 Nopsy로 옮기기, L3 VectorStore 교체, Aura semantic cache 채택.

---

## 실구현·배선 잔여 (2026-12-22 코드 대조)

문서·스키마·헬퍼는 있으나 실행 경로에 없는 항목. graph walk는 M4 행이 정본이다(2026-12-23 완료).

- [x] **임베딩 경로** — LLM Gateway `POST /v1/embeddings` · capture 커밋 뒤 embed · CronJob `aura-memory-embed-cron`이 누락분·기존 행 채움 — [`deploy/docs/memory-embedding.md`](deploy/docs/memory-embedding.md)
- [x] **recall vector 분기** — 질문 임베딩 + `iterative_scan` · 유사도 하한 0.45 · BM25와 RRF 합류 · 실패 시 BM25만
- [x] **체크포인트 live** — agent 배포에 Pooler DSN 주입 · Python writer/resume(`final` 행 · resume `seq` 연결 · Node 패리티) · 랩 Node·Python 행 확인(2026-12-24) · 턴 상태 복원=HITL 2단계
- [x] **LLM Gateway Circuit Breaker 배선** — 비스트림·스트림 공용 · 연속 장애 5회 → 30초 차단 · 4xx 거절은 제외 — [`services/llm-gateway/DESIGN.md`](services/llm-gateway/DESIGN.md)
- [x] **OTel 계측** — 스팬 생성·전파·NATS 송신 코드 완료(Gateway·LLM Gateway·agent/mcp Node·Python) · 랩 PASS(2026-12-23 · 한 트레이스 끝까지 · Phoenix 조회)
- [x] **NATS mTLS 클라이언트 지원** — Rust·Node·Python 연결이 `NATS_TLS_{CA,CERT,KEY}_FILE`로 mTLS · 없으면 평문 — [`deploy/docs/nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md)
- [x] **NATS mTLS 적용** — **랩 적용(2026-12-24)** · 인증서가 있는 클라이언트만 접속 — [`nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md)
- [x] **샌드박스: 권한 축소 + Egress 차단** — `default` 전체 deny-default · 비root/seccomp · 랩 적용(2026-12-23) — [`mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md)
- [~] **샌드박스: 번들 정적 분석** — **랩 적용(2026-12-23) · 경고만** — 등록·활성화 때 검사 · 버전별 결과를 Admin에 표시 · 활성 번들 재검사 — [`bundle-static-scan.md`](deploy/docs/bundle-static-scan.md) · 검사할 수 있는 활성 번들은 경고 없음 · 잔여: 명령 실행·`eval`·`/secrets`·코드에 적힌 키를 거부로 전환 · **담당: 민경**
- [x] **샌드박스: 외부 주소 등록 + `aura-egress-proxy`** — Admin에서 버전별 등록 · 등록하면 허용 · 감사 · `smoke-egress-proxy.sh` — [`egress-registration.md`](deploy/docs/egress-registration.md)
- [x] **외부 주소 강제** — 커넥터 주소 등록 · `enforce` · 직접 443 차단 · 랩 적용(2026-12-23) — [`egress-registration.md`](deploy/docs/egress-registration.md)
- [~] **외부 주소 승인 절차** — 지금은 ops가 등록하면 바로 허용 · **외부 고객이 번들을 올리기 전까지 보류(2026-12-28)**
- [~] **LLM 사용량·비용 한도 저장** — LLM Gateway 메모리에만 있어 재시작하면 0부터 다시 집계 · **지금은 필요 없어 보류(2026-12-23)**
- [~] **입력 시크릿 토큰 분리** — 외부 공개 전 필수 · 시점과 조건은 「공개 계획」 · **담당: 민경 · 보류**
- [x] **`aura.events.control.secrets.rotated`** — control-admin이 시크릿을 쓰거나 지울 때 발행 · mcp-invoke 4종이 구독해 캐시를 바로 비움(TTL ≤60s는 유지) · 랩 배포(2026-12-28 · 실제 이벤트 확인은 전) — [`nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md)
- [ ] **`memory_audit` 기록** — svc-memory 쓰기 경로
- [-] **저장 암호화 + 키 파기** — won't-do(2026-12-28) · OpenBao와 사용자별 키 파기를 쓰지 않음
- [ ] **OpenBao Transit 코드 제거** — PR #129·#130의 Transit 클라이언트 · 첨부 서버 암호화 · `content_ref.enc` 필수 · erase 키 파기 · `encrypted_refs`/`encryption_keys`를 걷어내고 첨부 presign PUT과 직접 파기를 되살림
- [x] **백업 복구 뒤 재파기** — 복구 시점 이후 완료된 요청을 다시 실행(완료 시 사용자 ID를 지우므로 재실행용 식별자 보관 방식부터 결정) · 그 전까지 수동 절차 — [`backup-restore.md`](deploy/docs/backup-restore.md) «개인정보»
  - 2026-12-28 설계 확정: 외부 S3 전용 버킷의 파기 기록(90일) · `subject_hash` 대조 · 백업 30일 · 원래 승인 시각으로 재실행 · 기록에 없는 활성 요청은 취소 — [`compliance-erase.md`](deploy/docs/compliance-erase.md) «백업 복구 뒤 재파기»
  - 2026-12-28 구현: 파기 기록 선기록 · `restore-reerase.sh` · 복구 뒤 개방 차단 · 백업 `--keep-days` 30
  - 2026-12-29 Cloudflare R2에 백업 · 파기 기록 버킷과 랩 Secret `aura/aura-erase-log` 준비 · 파기 기록은 90일 bucket lock으로 삭제·덮어쓰기 차단 · lock이 돌려주는 409도 기존 기록을 비교해 처리
- [x] **행 없는 개인 시크릿 방지** — 만들 때는 행을 먼저, 지울 때는 K8s 값을 먼저 처리해 도중에 멈춰도 값만 남지 않음 · 랩 적용 — [`compliance-erase.md`](deploy/docs/compliance-erase.md)
- [x] **파기 범위 밖 사본** — 로그·OTel 보존 기간 · LLM 제공자/외부 MCP 삭제 요청 · 번들 내부 검사(결과에 `not_checked`로 표시)
  - 2026-12-30 결정: 백업은 30일 보관 + 복구 뒤 재파기 · 컨테이너 로그는 클러스터 기본 회전(운영 전제) · OTel 트레이스는 5일 만료 · Phoenix 데이터셋·실험·평가 결과는 파기 대상 아님 · LLM 제공자·외부 MCP는 운영자 수동 삭제 요청 · 번들 내부는 소유자 책임으로 고지만 · 네 키는 `not_checked`에 두고 처리 방식을 `not_checked_policy`에 함께 적음 · 외부 이관 패킷의 포함 여부는 미결([`human-escalation.md`](deploy/docs/human-escalation.md) §6) — [`compliance-erase.md`](deploy/docs/compliance-erase.md) «확인하지 않는 범위»
- [x] **`agent.invoke.error`에 tenant/session** — task-bridge가 agent·mcp 실패 이벤트에 원본 task의 소유자를 적고 erase가 판정 · 200으로 답한 Python 실패도 error 토픽으로 · `will_retry` — [`deploy/docs/nats-task-bridge.md`](deploy/docs/nats-task-bridge.md)
- [x] **Python `agent.invoke.done`에 tenant/session** — task-bridge가 agent·mcp done 이벤트에도 원본 task의 tenant/session/run을 적음(Function 코드 변경 없음)
- [x] **`agent_checkpoints` 보존 기간** — `created_at`부터 14일 · 참여자 원장 97일(연장 없음) · 기존 TTL CronJob · A2A 연속성 14일 — [`agent-checkpoints.md`](deploy/docs/agent-checkpoints.md)
  - 2026-12-30 결정: 체크포인트 14일 · 파기 판정은 참여자 원장(답변 원문·`state`는 14일) · 원장 97일 연장 없음 · `AURA_EVENTS` 90일 유지 · 97일 뒤 공유 판정 차이와 원장까지 없을 때 `404 principal_not_found`는 한계

---

## 탈퇴·해지

설계: [`deploy/docs/offboarding.md`](deploy/docs/offboarding.md). `compliance.erase`와 **별도 기능**이고, 마지막 단계에서 erase를 부른다(`origin` · `origin_ref`). 마일스톤 미배정.

- [ ] **사용자 탈퇴(User Offboarding)** — 접속 차단 · 권한 회수 · 개인/공유 에이전트·MCP 소유권 처리(이전 대상 미지정이면 승인 불가) · 감사 기록 비식별화 · 계정 삭제 → erase(`scope=user`)
- [ ] **테넌트 해지(Tenant Offboarding)** — 테넌트 정지 · 유예 · 전체 자산/번들/시크릿/계정 정리 → erase(`scope=tenant` · `archive/` 포함)
- [ ] **선행 결정** — 시작 권한 · 이전 대상 기본값 · 감사 보존 기간 · 해지 유예·반출 · 재가입 차단([목록](deploy/docs/offboarding.md#구현-전에-정할-것))
- [ ] **파기 화면** — Admin UI에서 계획·승인·결과(지금은 HTTP API만)

---

## M6 — 관리 UI 1차 MVP (ops-only)

**목표**: 플랫폼 ops가 `source_meta`/`user_meta`·번들을 등록·활성화하고, resolve가 Pooler에서 동일 식별자를 읽는다. Chat UI·테넌트 admin·과금 SPA는 비범위.

**작업**

- [x] 계약·문서 봉인 — [`deploy/docs/admin-ui-mvp.md`](deploy/docs/admin-ui-mvp.md) · ARCHITECTURE §2/§6.1 · `svc-control-resolve` 관리 HTTP 경로 교체 · `control_audit` DDL
- [x] `svc-control` 관리 HTTP — tenants/sources/overlays/presign/activate/retire · 서버측 object-store(RustFS) sha256 · `control_audit` · Bearer ops-only · `X-Aura-Tenant-Id`
- [x] resolve Pooler SELECT — `pooler-lookup.js` + `withTenantTx` (`set_config(..., true)`)
- [x] Admin UI MVP (`services/admin-ui`) — Tenant picker · Sources · Bundle 등록 · overlays
- [x] 게이트 — `check-admin-ui-mvp.sh` + control admin/pooler selftests

**성공 기준**

- ops 등록 → activate(서버 checksum) → resolve가 `active` 동일 식별자 반환(Pooler lookup).
- 타 테넌트 GUC로 0건 · checksum 불일치 activate 거부 · UNIQUE 재등록 409 · audit+reason · 시크릿 평문 없음.

**Non-goals:** tenants/ACL 테이블 · 테넌트 admin SSO · 과금 SPA · DLQ/PITR/erase 콘솔 · Chat UI.

---

## M6.1 — Admin UI React 재설계 (ops-only)

**목표**: vanilla MVP를 React+TS+Tailwind+shadcn 스택으로 승격하고, 관리 대상 인벤토리·PG SoR·KV=Gateway-only·`GET /v1/audit`를 봉인한다.

**작업**

- [x] 계약·문서 — [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) · ARCHITECTURE §2/§6.1.1 · ROADMAP · AGENTS
- [x] Vite + React 19 + TS + Tailwind + shadcn + TanStack Query + Zustand + RHF/Zod SPA
- [x] `GET /v1/audit` + Audit 화면 · Sources/Bundles/Overlays parity
- [x] 게이트 — `check-admin-ui.sh` + Vitest + `npm run build`

**성공 기준**

- ops 등록 → activate → resolve 동일 · Audit 조회 · UI가 NATS/Gateway HTTP를 열지 않음 · Zod가 `runtime` in config·plaintext secrets 거부.

**Non-goals:** Phase 2 quota 본배선 · tenants/ACL · SSO · 과금 SPA · Chat · memory 정책 Admin 쓰기 · control-admin KV 직접 접속.

---

## M6.2 후보 — Admin UI 후속 (ops-only)

**목표**: Tenant SoR·Phase 2 quota 배선. 한도 정책 편집과 SSO는 분리.

**작업**

- [x] `tenant_meta` DDL + Admin HTTP/UI alias (UUID + `display_name` · RLS) — OIDC/SSO **제외**
- [x] Phase 2 quota **조회·리셋** — UI → control-admin `GET/POST /v1/quotas/…` · injectable `quotaLimiter`/`quotaRpc` (live NATS RR→Gateway 배선=후속) · 한도 숫자 편집 UI **금지**
- [x] `source_meta.function` 컬럼 분리 — custom Router 이름 · zip `entrypoint`와 CHECK로 상호 배타 · Bundles UI 분기
- [x] Tenant scaffold + Sources Download — [`scaffolds/`](scaffolds/) · `GET /v1/sources/{id}/bundle` (custom 제외)
- [~] **Quota 한도 수정** (`rate`/`burst`/`maxInflight` · 플랜 tier) — PG `tenant_plan`(후보) SoR + Gateway 로드 · **이번(M6.1/M6.2 조회·리셋) 범위 밖** · M5/후속 티켓으로 승격 시 착수
- [x] live `aura.rpc.gateway.quota` Core RR 배선 — control-admin `quotaRpc` → bridge → Gateway `POST /rpc` peek/reset · 카운터 저장소는 이후 JetStream KV로 이관(「공개 계획」)
- [x] Gateway payload `function` 스탬프 live 배선 (`resolve.function` → task) — **정정 2026-12-22:** 구현됨 — `services/gateway/src/lib.rs` `task["function"]` · task-bridge 소비
- [x] **Overlay `secrets_ref` Secret 이름 combobox** — `GET /v1/secrets` 이름·키 메타 · UI combobox(자유 입력 병행) · 값 노출 금지 · [`secrets-k8s-ref.md`](deploy/docs/secrets-k8s-ref.md)
- [x] **Admin Secret 쓰기(write-only)** — Create/Rotate drawer → `PUT /v1/secrets/{name}` · merge 시 blank=keep · `secrets_ref` 자동 기입 · 값 재조회 없음 · at-rest=etcd · control-admin SA+RBAC(`deploy/k8s/mcp-secrets` · `control-admin`)
- [-] **Overlay `secrets_ref` multi-scheme / OpenBao 값 스토어** — won't-do · OpenBao는 Aura 전체에서 쓰지 않음(2026-12-28)
- [x] **번들 입력 항목·개인 시크릿·바인딩** — [`bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md) §11 순서: DDL+스키마 검사 → resolve parity → secrets-resolver ns ref·API 읽기·값 선택 → mcp-invoke 4종+RBAC → control-admin `/v1/me/secrets`·`/v1/me/inputs`·activate 검사 → Admin 입력 항목 편집기 → Chat 프로필·빌더·채팅 전 점검 → 랩 E2E · 후속: agent 번들 입력 · OAuth · `any_of` · global MCP 테넌트 공통 키 · erase 연동 · **Done 2026-12-16** · main `051555f` · GHCR `sha-051555f` · `check-bundle-inputs.sh`+`smoke-bundle-inputs-e2e.sh` PASS · tenant_cd test+qa+aa+prod

**Non-goals:** OIDC/SSO · KV 직접 접속 · Admin→Gateway HTTP · 과금 SPA · Admin Secret **값 재조회** · resolve NATS 평문 secrets · OpenBao를 MCP/agent 시크릿 SoR로 도입.

---

## HITL 거버넌스 — 도구 실행 승인

설계 기준은 [도구 실행 승인](deploy/docs/hitl-approval.md)이다(§1 #22 · §9.8). 각 단계는 테스트 실패 → 구현 → 통과 순서이며, `AURA_HITL_ENFORCE=off` 기본이라 병합해도 기존 동작은 바뀌지 않는다.

**담당: 민경 · 1단계 완료 · 랩은 `on`(2026-12-24)** — factory 티켓을 만들지 않는다. 2·3단계는 1단계를 써 본 뒤 시작 여부와 담당을 정한다.

### 1단계 — 강제 게이트 (in-process 대기)

1. [x] **설계 문서** — 계약 #22 · §3.4/§3.5/§6.1/§9.8 · `hitl-approval.md` · 컴포넌트 DESIGN · Chat/Gateway wire.
2. [x] **정책 DDL·resolve** — `deploy/sql/control_tool_policies.sql`(ensure · FORCE RLS) · `control_audit.detail` · `kind=mcp` resolve `tool_policies` 합성(가장 엄격 · 버전 NULL 상속 · `*` · `unavailable`) — Rust `aura-control-resolve`와 Node `tool-policies.js`(Admin 미리보기)가 같은 사례 파일로 테스트. 라이브가 아닌 Node `pooler-lookup`에는 넣지 않음.
3. [x] **Admin 정책 CRUD** — `/v1/tool-policies` + audit · Admin UI «Tool policies»(annotations 힌트 · 유효 모드 미리보기).
4. [x] **`agent_invoke` 게이트(Node·Python)** — `bindMcp` 판정 · `deny` 목록 제외 · interrupt emit · `waitHitl` 실효 타임아웃 · 결정별 도구 결과 · 비대화형 거부 · 서브에이전트 동일 · `shadow` 모드.
5. [x] **Gateway 증인** — 대기 interrupt 기록 · 409 · JCS 해시 재계산 · Ed25519 증명 · `hitl.decided` · 키 Secret/ConfigMap 매니페스트.
6. [x] **`mcp_invoke` 2차 검증(Node·Python)** — 증명 검증 · 인자 해시 대조 · `jti` 파드 캐시 · `approval_denied` 이벤트 · 번들 직접 `aura.rpc.mcp.tool` 발행 차단 사례.
7. [x] **감사 consumer** — `aura_control_hitl_audit` durable · 멱등 INSERT · Admin Audit `hitl.*` 필터.
8. [x] **Chat 승인 카드·빌더 배지/토글** — `HitlForm` 확장 · 재연결 409 처리 · History `hitl` 조각.
9. [x] **게이트** — `check-hitl-approval.sh` · `smoke-hitl-approval-e2e.sh`(로컬 전 구간: 승인·편집·거부·타임아웃·차단·우회 · Node/Python).
10. [x] **Gateway 토큰 인증** — `AURA_AUTHN_BYPASS` 기본 off · Chat이 로그인 토큰 전송 · 비밀값 이름 `AURA_HMAC_SECRET`로 통일([`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md)).
11. [x] **랩 적용(2026-12-24)** — 배포 → `AURA_HMAC_SECRET`을 저장소 기본값에서 교체(2026-12-23 완료 · Secret `aura-hmac`) → 정책 등록 → `shadow` 관측 → `on`.

### 2단계 — 장시간 승인 · 승인자 분리

- [ ] AG-UI 1.1 `RUN_FINISHED outcome=interrupt` + `resume[]` 새 run · `agent_checkpoints` 재개(LangGraph 상태 복원 · Node/Python).
- [ ] `approver=group:<id>|tenant_admin` · 승인 대기함(Chat) · `critical` 본인 승인 금지.
- [ ] 클러스터 단위 `jti`(NATS KV) · Gateway 대기 interrupt·`RunRegistry`·`after_seq` 버퍼 공유(쿼터 카운터는 이관됨).
- [ ] A2A `TASK_STATE_INPUT_REQUIRED` → `hitl.request` 연결.

### 3단계 — 추론 투명성

- [ ] AG-UI `REASONING_*` · LLM Gateway 추론 요약 채널 · Gateway 허용 목록 · History `reasoning` 조각 · 테넌트 표시 옵션 · 승인 카드에 직전 추론 요약.

---

## 인간 담당자 이관 (Escalation)

설계: [`deploy/docs/human-escalation.md`](deploy/docs/human-escalation.md). 인간 담당자가 함께 서비스를 제공하는 도메인 전용 opt-in(`cfg.escalation`)이며, **인간 담당자의 UI·큐·도구 실행 환경은 Aura 범위 밖**이다(전달은 기존 MCP 경계만 · 마일스톤 미배정).

- [~] **`agent_invoke` 이관 패킷 조립·전달** — 내장 `escalate_to_human` + 핸들러가 `memory_recall`(슬롯 예산 내)·대화 `messages`/입력·연결된 MCP 목록(`tools/list`+유효 정책)·실제 호출 파라미터/리턴값(`maskSecrets`·200 KiB 상한)을 합쳐 `cfg.escalation.target` MCP 호출 · 멱등 키 · `reference_id` 확인 시에만 성립
- [~] **런 종료·세션 잠금·감사** — `CUSTOM escalation.handed_off` + `aura.events.agent.escalated` → `control_audit` · 즉시 `RUN_FINISHED` · `memory_chat_sessions` 이관 표시 + 후속 `agent.invoke` `409 session_escalated` 차단 · Chat 접수 안내 카드 및 새 대화 분리
- [~] **선행 결정** — 대상 MCP 입출력 규약 · 세션 재개(`reopen`) 허용 여부 · 긴 대화 원문 참조 방식 · 빌더 노출 범위([목록](deploy/docs/human-escalation.md#6-구현-전에-정할-것))

---

## 장기 비동기 응답 처리 (Suspend & Resume)

설계 초안: [`deploy/docs/async-suspend-resume.md`](deploy/docs/async-suspend-resume.md). 수 분~수일 걸리는 **MCP 외부 비동기 작업(웹훅·폴링 SEP-2663) · A2A 장시간 작업(Push/Poll) · HITL 2단계 장시간 승인**을 단일 중단·재개 메커니즘으로 일반화한다(Temporal/Restate 별도 엔진 비채택 · 대기 중 파드/Fair Queue 점유 0 · 마일스톤 미배정).

- [~] **대기 원장·중단 경로** — `control_async_waits` DDL(FORCE RLS · `svc-control` 유일 쓰기) · 조기 웹훅 레이스 방지용 `aura.rpc.control.wait_prepare`(`status='preparing'` + `callback_url` 선발급) · `agent_invoke` `agent_checkpoints`(`kind='interrupt'`) 저장 + `RUN_FINISHED outcome=interrupt` 종료로 Fair Queue 슬롯 즉시 반환
- [~] **깨우기 3경로 합류·재개** — ① 외부 웹훅 `POST /hooks/v1/waits/:wait_id`(토큰 해시 검증 · 대형 결과는 `refs/` `content_ref`) ② 폴러(`next_poll_at` → `aura.rpc.mcp.tool` / A2A `GetTask` 단발 조회 · 완료 전 LLM 미호출) ③ HITL 2단계 결정 → 원자적 단 1회 `status='resuming'` 전이 → `aura.rpc.gateway.resume`(Fair Queue 통과 · 새 `run_id`) → 체크포인트 복원 및 `tool_call_id` 결과 주입
- [~] **만료·취소·파기 연동** — 필수 `expires_at` 만료 처리 · 사용자 취소(`tasks/cancel` / `CancelTask`) · `compliance.erase` 및 `agent_checkpoints` 보존 예외 연동
- [~] **선행 결정** — 외부 웹훅 공개 경계/속도 제한 · 폴러 실행 형태(CronJob vs `control-admin` 루프) · 복수 도구 동시 대기(`barrier`) · 최대 대기 TTL 상한([목록](deploy/docs/async-suspend-resume.md#8-구현-전에-정할-것))

---

## Agent 관측 (Phoenix + DeepEval)

설계 기준은 [Agent 관측 · 평가 · 개선](deploy/docs/agent-observability-phoenix.md)이다(§1 #17 · §9.2 · §9.9). 각 단계는 테스트 실패 → 구현 → 통과 순서다.

1. [x] **설계 문서** — 계약 §9.9 · 결정 로그 · Opik 대체.
2. [x] **속성 정책 라이브러리** — Node `services/otel` · Rust `crates/aura-otel` · Python `services/otel/python` · 허용 목록 확장(LLM·엔진·MCP) · 원문 opt-in redact/8192자 절삭 · 검사 순서 통일 · 공용 fixture `services/otel/testdata/attr-policy.json` · Node 마스킹 자체 포함(`services/otel/mask.js`).
3. [x] **`traceparent` 전파** — NATS 헤더(Gateway → task/rpc 브리지 → `agent_invoke` → `mcp_invoke`) · LLM Gateway HTTP(`traceparent` · `X-Aura-Session-Id` · `X-Aura-Run-Id`) · 왕복 보존 테스트(브리지 HTTP 헤더 · Node/Python NATS 헤더 · LLM 클라이언트).
4. [x] **NATS 스팬 exporter 래퍼 + LLM Gateway 스팬** — Node `services/otel/trace.js`·Python `aura_otel_trace.py`·Rust `aura-otel::trace`(의존성 없는 OTLP 인코더 · 3언어 동일 바이트 fixture) `aura.otel.traces` 배치 발행(≤64스팬·512 KiB)·드롭 · `llm-gateway` `aura-nats` 연결 · TTFT/TPOT · 엔진 스냅샷 백그라운드 수집(vLLM/SGLang · ollama 생략) · opt-in SoR `tenant_meta.capture_content`(Admin `PATCH /v1/tenants/:id` · 감사) → agent resolve `capture_content` → `agent_invoke`(Node·Python)가 `x-aura-capture-content: true` 송신 · Admin UI Tenant 화면 토글.
5. [x] **`agent_invoke`/`mcp_invoke` 스팬(Node·Python)** — Gateway 런 루트 스팬 + agent·tool·`mcp.invoke` 스팬 · LLM 스팬 중복 금지 · 번들에 tracer 미전달 · 아카이브에 tracer 파일 포함. **랩 PASS 2026-12-23**(한 트레이스에 5개 스팬 부모 연결 · `x-aura-traceparent`).
6. [x] **OTLP 인젝터** — `services/otlp-ingester/`(Rust) · NATS Core `aura.otel.traces` queue-group 구독 · 상한 `mpsc`+더블 버퍼 · 런타임 `sqlx::query`+`PgPool` 벌크 INSERT(누적 컬럼 Phoenix 규칙) · 5일 보존 삭제(매시간) · `alembic_version` 검사(불일치 시 적재 중단·복구 시 재개) · `deploy/k8s/otlp-ingester/` · GHCR `aura-otlp-ingester` · Phoenix 적재 결과 비교 픽스처 · 로컬 E2E `deploy/dev/otlp-ingester/run-live-tests.sh` PASS. **랩 PASS 2026-12-23**(GHCR 이미지 배포 · 스팬 적재 · Phoenix 조회).
7. [x] **Phoenix 매니페스트** — `deploy/k8s/phoenix/`(23.2.0 · migrate Job · 비루트·읽기 전용 FS) · 스키마 `phoenix` · 읽기 전용 `replicas=1` 기본 · `PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`(내장 보존 삭제 비활성) · 인증(`ensure-phoenix-secret.sh`) · ops 전용 · PG 연결 경로 실측(transaction PgBouncer OK). **랩 PASS 2026-12-23**(로그인 → 스팬 조회 · `capture_content` 켜면 LLM 스팬에 원문 · 끄면 없음).
8. [-] **DeepEval 개발자 PC 스위트** — 폐기(2026-12-26). 평가는 클러스터 Job으로 대체.
9. [-] **골든셋 승격 스크립트** — 폐기(2026-12-26). PC DeepEval 픽스처 전제.
10. [x] **DeepEval Job** — ns `aura` · Phoenix REST 데이터셋·실험 · Gateway invoke · DeepEval 메트릭 전부 · 점수 annotation · 평가 principal · capture 생략 · Judge는 LLM Gateway.
11. [~] **Admin Evaluations** — 코드 완료 · 랩에 계정·권한 적용(2026-12-28 · 평가 principal의 에이전트 호출과 DeepEval 채점 확인) · 랩에서 실험을 끝까지 실행해 점수 저장 확인(2026-12-28) · 실험 결과→에이전트 트레이스 연결 · 테넌트 컨텍스트 · 실험 목록·진도(Phoenix REST + Job 상태) · 새 실험 시작. Phoenix UI 딥링크 없음.
12. [x] **control-admin Job RBAC** — ns `aura` Job 생성·조회. 스펙은 Job env.
13. [x] **HITL 평가 principal** — `aura-eval` · `required` 통과 · `deny` 유지 · Gateway 자동 승인 증명 · mcp 2차 검증 · Job SA TokenReview.
14. [x] **평가 턴 capture 생략** — Chat History·topic LTM 미적재.

**Non-goals:** Collector · 관측 스팬 JetStream 적재 · Phoenix 내장 보존 삭제 · Phoenix 포크 · 테넌트 Phoenix UI · 개발자 PC DeepEval · 무손실 감사 · 인젝터 `span_costs` 계산.

---

## Chat UI — Gateway invoke+SSE SPA

**목표**: 테넌트 대화형 SPA가 Gateway `invoke`+SSE만으로 턴을 소비한다. Admin Chat 탭·별도 Deployment 비채택.

**작업**

- [x] 계약·문서 — [`deploy/docs/chat-ui.md`](deploy/docs/chat-ui.md) · ARCHITECTURE §1 #13 · `check-chat-ui.sh`
- [x] `services/chat-ui` SPA — Vite+React+TS · admin-ui 스택 정렬 · `base=/chat/`
- [x] admin-ui nginx bake — `/chat/` + `/agent/`(SSE `proxy_buffering off`) · `/v1` 카탈로그 읽기
- [x] 선행 게이트 — Gateway lab E2E **live SSE** PASS (`stream_pump_deferred_to_canary` FAIL)
- [x] prod 셸 — Settings(localStorage) · active agent 픽커(빈 목록=Send 비활성) · 비보안 HTTP `newId()` 폴백
- [x] OIDC — 엣지 `oidc` 모드로 구현(아래 「본배선」) · 고객 IdP 연결은 테넌트별 적용
- [-] assistant-ui LocalRuntime / CopilotKit 패키지 치환 — **자체 AG-UI 클라이언트 유지**(아래 UX 슬라이스)
- [-] Gateway cancel RPC 단독 — **AG-UI 업링크 슬라이스로 흡수**(아래)

**성공 기준**

- 브라우저 → Gateway + control-admin `/v1`(빌더); Admin Chat 탭 없음; soft-skip SSE로 Chat live 검증 금지.
- 갤러리=`ephemeral=false` active · 시크릿 Key UI는 admin만.

**Non-goals:** OpenAI façade · 별도 `aura/chat-ui` Deployment · Admin Chat 기능 · CopilotKit Runtime/`HttpAgent` 직결.

---

## AG-UI 풀스택 (B+) · A2UI

**목표**: `aura.stream` = AG-UI+`seq`. Agent emit(START/CONTENT/END·ARGS·stable IDs). Gateway pass-through + `after_seq` buffer. 업링크=`aura.control.<run_id>`. GenUI=A2UI. **202+SSE SoR**.

**작업**

- [x] 계약 — ARCHITECTURE §1 #13 · §3.5 · §7 · [`gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md)
- [x] Node RunControl 패리티 · Gateway WS 양방향 · SSE `after_seq` · RunAgentInput normalize
- [x] `agent_invoke` AG-UI emit (`ag-ui-emit` / `ag_ui_emit`) · `emit_a2ui` catalog · wait loops
- [x] Chat UI — updateDataModel/@path · A2UI 렌더 · a2uiAction · AG-UI client

**성공 기준**

- 스트림·클라이언트가 AG-UI(+seq)만 소비; cancel/HITL/A2UI action이 agent까지 도달; catalog 밖 거부.
- terminal = `RUN_FINISHED`/`RUN_ERROR`(+ 이행기 Aura) · inflight release 정합.

**Non-goals:** UX JetStream화 · 단일 POST 즉시 SSE façade(SoR 아님) · OIDC · CopilotKit 호스티드 필수.

---

## Chat UI UX (갤러리+빌더 · CopilotKit 채팅 패턴)

**목표**: Aura Chat = 소개서 IA(갤러리·CreateAgent·테스트 채팅) + CopilotKit식 HITL/툴/reconnect를 **자체** `ag-ui-client`+A2UI로. **202+SSE/WS SoR**. 참고 출처는 문서만(`Didim*` 코드/UI 금지).

**참고만 (계승·의존 금지):** 소개서 UX · [copilotkit.ai](https://copilotkit.ai) · `useHumanInTheLoop` · `useFrontendTool` · thread reconnect.

### P0 — MVP

- [x] **Gallery** — 검색+에이전트 카드 · `ephemeral=false` · Aura Chat 브랜드/비주얼 토큰
- [x] **CreateAgentModal** — 이름/목표/지시/창의성/도구 체크 + 테스트 채팅 · Key는 Admin 안내
- [x] **`source_meta.ephemeral`** — DDL · create/list/publish · 7일 CronJob retire
- [x] **HITL 폼** — 승인·거부·payload → `hitl.resume`
- [x] **툴 카드** — ARGS partial → End/Result · running/complete/error
- [x] **Frontend tool registry** — allowlist → `tool_result`
- [x] **`after_seq` reconnect (lab smoke)** — `smoke-gateway-after-seq.sh`
- [x] **`after_seq` Chat UX** — SPA `lastSeq` 재구독 (visibilitychange) · **재invoke 버그 → 아래 P0에서 수정**
- [x] **A2UI Citation** — catalog 확장
- [x] **admin-ui secrets** — Key·연결 테스트 UX 슬라이스
- [x] cfg **reasoning** 필드 있을 때만 UI

### Prod 고도화 (2026-12-08)

**코어 (계약·DDL·평가·UI·체크) — 완료**

- [x] **계약 문서** — AuthN 엣지 · ACL B2 · memory History · chat-ui Non-goals 재작성
- [x] **AuthN 코어** — `crates/aura-principal` · GW `authn.rs` · lab bypass
- [x] **ACL 코어** — `control_acl.sql` · `acl.rs` 평가(agent/MCP)
- [x] **Gallery/Builder** — visibility 필터 · 즐겨찾기 UI · MCP 체크+Admin 안내 · 창의성 슬라이더
- [x] **History UI** — DDL+`chat_history` 모듈 · 사이드바 list/rename/hide · hydrate 클라이언트
- [x] **첨부·피드백 UI** — attachments 가드 · Composer 첨부 · 👍👎 · 오류 토스트 복사
- [x] **체크** — `check-chat-authn-edge` · `check-chat-identity-acl` · `check-chat-history-memory` · chat-ui 게이트 연동

**Prod 안정성·정합성 (P0 · Prod 차단)**

- [x] **`subscribeRun(runId, afterSeq)`** — GET events만 재구독 · `visibilitychange`가 `client.run`/새 invoke 금지 · (선택/`[~]`) WS `/agent/v1/runs/:run_id/ws`
- [x] **Frontend tool** — `TOOL_CALL_END`/`status === 'complete'` 이후에만 `runFrontendTool`
- [x] **`listActiveAgents` 매핑** — `config`(goal·visibility·owner) 보존 · 갤러리 `includeEphemeral`로 초안 필터
- [x] **CreateAgent dirty** — 설정 변경 시 새 ephemeral 버전 · MCP=`GET /v1/sources?kind=mcp` · 모달 close(X/ESC) UX
- [x] **Lab settings 격리** — `LAB_DEFAULTS`/SettingsDrawer = `import.meta.env.DEV` 또는 명시 lab 플래그 · Prod는 엣지 쿠키/JWT만

**본배선 (live) — 잔여 · 권장 순서**

1. Pretendard 로컬 번들(아래 P1) · Lab settings 격리(위 P0) 후
2. 엣지 AuthN → ACL enforce → History HTTP → favorites → 첨부 upload → 피드백 영속 → Chat 셀프서비스 → Admin ACL CRUD

- [x] 엣지 **`aura-auth` local** (PG `local_auth_credentials` · bcrypt · HMAC mint · nginx `/auth/` · `check-chat-authn-edge` · `smoke-local-auth`)
- [x] 엣지 oauth2-proxy / `oidc` 모드 · claims→`/auth/oidc/exchange`→내부 JWT · nginx `/oauth2/` · `smoke-oidc-auth` (고객 IdP Secret·replicas≥1은 테넌트 적용)
- [x] list/resolve/invoke · MCP tool **ACL enforce live** (`AURA_ACL_ENFORCE` · resolve `acl_denied` · list filter · mcp-invoke 403 · `smoke-acl-enforce`)
- [x] History HTTP live — `list`/`rename`/`hide`/`hydrate` · capture persist upsert · recall HTTP + admin proxy · `smoke-chat-history`
- [x] 즐겨찾기 SoR — `control_favorites` ↔ Gallery 토글 · `/v1/favorites` · `smoke-chat-favorites`
- [x] 첨부 `content_ref` 업로드 · DragOverlay · invoke 배선 · `smoke-chat-attachments`
- [x] 피드백 영속/감사(👍👎) — `control_chat_feedback` + audit · `smoke-chat-feedback`
- [x] Chat 셀프서비스 쓰기 — 프로필·내 그룹 · 공개범위 · **헤더 유저/로그아웃**(벨=후속) · **내 agent 수정/retire** · `smoke-chat-self-service`
- [x] Admin ACL CRUD UI — 유저/그룹 · agent/MCP grant · `smoke-admin-acl-crud`
- [x] **Platform catalog ACL** — `private|group|tenant|global` · `AURA_PLATFORM_TENANT_ID` · list/resolve 이중 TX · MCP `tenant`/`global` grant · Chat `global` 거부 · `check-chat-identity-acl` · `smoke-acl-enforce`
- [x] **STATE_SNAPSHOT** 패널 · **`messageId` 버블 분리**(단일 concat 금지) · `check-chat-state-snapshot`
- [-] 스케줄 · ops 대시보드 — won't-do(이 슬라이스; Non-goals)
- [x] Suggestions — 새 대화 시작 문구·추천 질문(이름·목표 기반 규칙 + 소유자 직접 편집 · 2026-12-30 재개) · 후속 질문 추천은 범위 밖

**P1 운영성 · UX — 잔여**

- [x] API 관측 — sources/history/favorites/groups `[]` 삼키지 말고 401/403(재로그인)·5xx·빈 목록 구분 토스트 · `api-error.ts`
- [x] Pretendard **로컬 번들**(`pretendard` npm · dynamic subset) — CDN(`cdn.jsdelivr.net`) 제거 · `check-chat-ui` 게이트
- [x] 핵심 RTL — 갤러리 필터 · CreateAgent dirty 재적용 · HITL/`subscribeRun` 재연결 · `check-chat-rtl.sh`
- [x] **Local Auth Chat** — `GET /auth/mode` · Login · JWT 세션 · `POST /auth/password` · Admin ACL Set password · oidc 숨김 · `smoke-local-auth`
- [~] App 훅/스토어 분리 · `/chat/:sessionId` 라우팅 · 미사용 `aura-gateway-adapter` 제거 (P2)

### 검증

- `check-chat-ui.sh` · authn/acl/history checks · vitest · smoke · `Didim` 문자열 0 · GW에 IdP 클라이언트 부재
- P0: reconnect가 새 `run_id`를 만들지 않음 · tool은 complete만 · 갤러리 goal/visibility/초안 · dirty→새 version

**성공 기준**

- **코어:** 계약·principal·ACL 평가·History/Gallery UI·첨부 가드 · secrets는 admin · GenUI=A2UI.
- **P0:** 재구독·tool 가드·sources 매핑·빌더 dirty·Lab 격리.
- **본배선 완료 시:** 엣지 AuthN live + ACL enforce + History/favorites/첨부/피드백 SoR + Chat 셀프서비스·Admin ACL CRUD.

**Non-goals:** CopilotKit npm · `HttpAgent` 직결 · GW/control OIDC 내장 · 스케줄/ops 대시보드 · chat-ui Key UI · verbatim transcript · Highcharts/Lottie/탭바/`Didim*` 재도입.

---

## 플랫폼 서비스 Rust 전환 (계획 · 구현 후속)

**목표**: 플랫폼 핫패스·메모리 파이프라인을 Rust로. **테넌트 AI 번들·Admin UI는 Node/Python 유지.** Object Store(**RustFS 단독** · Garage 제거 완료)는 **별 인프라 트랙**(서비스 코드 Rust와 축 분리).

**현황 요약 (2026-11-29 · orbstack lab)**

| 축 | 상태 |
|----|------|
| Phase 0–1 | **완료** (workspace·CI·브리지 코드 + prod cutover) |
| Phase 2–5 | **로컬 패리티 완료** (`cargo test` · Gateway **8** · LLM Gateway **11** 등) |
| Deployment cutover | Gateway · LLM · control-admin · nats-rpc/task-bridge · memory-{capture,recall,batch} · control-resolve · compliance-erase → Rust `:local` · Node RS **desired=0** |
| Fission Function | 잔여=`agent/mcp-invoke` **Node/Python만** · Rust Function/`custom` 이미지 **미배선** |
| control resolve/admin | resolve **Rust** · `pooler_select` SQL · **sqlx Pooler DSN** · lab StubPooler fallback · admin live 경로 있음 |
| memory SQL | store/embed/consolidate/graph **실 SQL** · live `SqlxClient` + lab RecordingClient |
| sqlx | Phase 3 resolve **실배선** · Phase 4 memory live Pooler/S3 **완료** |
| Strangler 문서 | shadow→canary→cutover→deprecate→롤백 · lab `check-*.sh` 목록 **보강됨** · Function live canary **문서 완료** · live **실행 won't-do** |

**범위 (포함)**

- [x] `nats-rpc-bridge` · `nats-task-bridge` — 코드 패리티 + **prod cutover** (`:local` Rust ×2 · logo LABEL)
- [x] Gateway · LLM Gateway — 로컬 패리티(Gateway 8 · LLM 11) + **prod cutover**
- [x] `svc-control` — resolve/admin **코드 패리티** · control-admin **prod cutover** · resolve SELECT SQL(`pooler_select`) · sqlx Pooler DSN
- [x] **`memory_capture` / `svc-memory`** — Rust Deployment + **실 SQL**(store/embed/promote/graph) · live sqlx/S3(`pg_dsn`/`SqlxClient`/`AURA_S3_*`)
- [x] `agent_invoke` / `mcp_invoke` **오케스트레이터 rs만** — factory/`createAgent`/워커 Node/Python · Function cutover **미실시**

**비범위**

- Admin UI · 테넌트 agent/MCP zip · (워커용) `aura-nodejs-*` / `aura-python-*` Environment  
- **Object Store RustFS 어플라이언스**(별 트랙 · 랩 cutover 완료 · [`object-store-rustfs-migration.md`](deploy/docs/object-store-rustfs-migration.md))  
- Function live canary/cutover **실행** · PG/S3/provider live assert — **won't-do** (문서 체크리스트만 · Node/Python Function 유지)

**순서 (요약)** — Phase 0 기반 → 1 브리지 → 2 엣지 게이트웨이 → 3 control → **4 메모리(`memory_capture`→svc-memory)** → 5 invoke 셸.  
정본 시각화: 워크스페이스 캔버스 `service-rust-migration.canvas.tsx`.  
Strangler lab: [`deploy/docs/service-rust-strangler-lab.md`](deploy/docs/service-rust-strangler-lab.md) · Deployment 롤백 스크립트·side-by-side canary **제거 완료**(2026-11-28).

**Phase 0 (기반)** — [`deploy/docs/service-rust-phase0.md`](deploy/docs/service-rust-phase0.md) · [`crates/DESIGN.md`](crates/DESIGN.md) · `check-service-rust-phase0.sh`

- [x] Cargo workspace (`aura-envelope` · `aura-nats` · `aura-tenant-tx` · `aura-otel` · `aura-nats-smoke`)
- [x] envelope 패리티 · mTLS 가드 · tenant GUC `true` 전용 · otel/maskSecrets 패리티
- [x] CI `rust.yml` (test + clippy) · distroless 스모크 Dockerfile
- [x] 성공: Core RR + JetStream pull echo (`aura-nats-smoke`; live NATS는 lab optional)

**Phase 1 (NATS 브리지)** — 동일 queue-group/durable · inflight·AckWait 이식 · Strangler

- [x] `nats-rpc-bridge` Rust (`services/nats-rpc-bridge`) — mapping/inflight/handle 패리티 · distroless
- [x] `nats-task-bridge` Rust (`services/nats-task-bridge`) — AckWait≥150s · Progress heartbeat · MaxDeliver=5 · durable 동일
- [x] lab canary(동일 queue-group/durable) → 이미지 cutover → Node replicas 0 / deprecate (orbstack · `*:local` Rust ×2 · 2026-11-28)

**Phase 2 (엣지 게이트웨이)** — Gateway → LLM Gateway · client.js/py 유지

- [x] Gateway Rust (`services/gateway`) — UUIDv7 · Fair Queue · submit 202/429 · release · distroless · **parity_tests 8 passed**
- [x] LLM Gateway Rust (`services/llm-gateway`) — aura-auto · Fallback · billing stub · **parity_tests 11 passed**
- [x] lab canary → cutover → Node deprecate (orbstack · `*:local` Rust ×2 · Node RS desired=0 · 2026-11-28)

**Phase 3 (svc-control)** — `services/control`

- [x] resolve mergeConfigs / validate · `aura-tenant-tx` GUC · secrets 미노출 · **StubPooler**
- [x] control-admin stub `/v1` · audit mask(`aura-otel`) · distroless
- [x] lab cutover **control-admin** → `:local` Rust ×2 (StubPooler · logo LABEL · admin Node는 live Pooler)
- [x] `aura-control-resolve` Rust Deployment 이미지 · Pooler SELECT SQL(`pooler_select` · RecordingClient · Node `pooler-lookup.js` 패리티)
- [x] sqlx 실배선(후순위) · PG live — `pg_dsn`+`sqlx_pooler` · k8s `AURA_DATABASE_*` · lab StubPooler fallback · memory live=형제 후속

**Phase 4 (메모리)** — capture → store/embed/recall → consolidate/ttl/archive/object_gc

- [x] `memory/capture/rs` · `memory/rs` — PG 금지/가드 · candidates envelope · subject/idempotency (**로컬 패리티**)
- [x] **Rust Deployment 바이너리** — `aura-memory-capture` · `aura-memory-recall` · batch 4종 + cron · 이미지 `aura/memory-{capture,recall,batch}:local` · **Node memory/compliance 핸들러 삭제** · live sqlx/S3 배선 완료
- [x] **compliance-erase / control-resolve Rust** — `aura-compliance-erase` · `aura-control-resolve` · 이미지 `:local` · resolve sqlx Pooler DSN 완료
- [x] **실 SQL (store)** — `memory_items` INSERT/UPSERT (`store.rs` · GUC+ON CONFLICT · live `SqlxClient`)
- [x] **실 SQL (embed)** — `memory_embeddings` halfvec UPSERT (`embed.rs` · GUC+ON CONFLICT `(item_id, model_key)` · live `SqlxClient`)
- [x] **실 SQL** — graph write + consolidate soft_close+insert **완료** (live `SqlxClient`)
- [x] live Pooler/S3 · live `check-memory-*.sh` assert — `pg_dsn`+`SqlxClient` · k8s `AURA_DATABASE_*`/`AURA_S3_*` · `check-memory-live-pooler-s3.sh` · lab RecordingClient fallback

**Phase 5 (invoke 셸)** — 오케스트레이터만

- [x] `agent-invoke/rs` · `mcp-invoke/rs` — envelope · allowlist · checkpoints GUC · Node/Python 워커 유지 (**로컬 패리티**)
- [-] Rust orch Function 이미지 · lab canary/cutover — **won't-do** (agent/mcp Function = **Node/Python 유지** · Eric 2026-11-29 · factory `ba106d9e`)
- [x] Function live `check-agent-invoke.sh` / `check-mcp-invoke-dual.sh` canary 창 (**문서 보강 · 실행 범위 밖**) — [`service-rust-strangler-lab.md`](deploy/docs/service-rust-strangler-lab.md)

**Strangler 후반 (문서)**

- [x] shadow→canary→cutover→deprecate 절차 · Phase별 `check-*.sh` 표 · Deployment canary/롤백 아티팩트 **삭제**(계획 종료)
- [-] Function 경로 live canary/cutover 실행 (Deployment cutover와 분리) — **won't-do** (Eric 2026-12-01 · factory `ce1cc1e6`/`032e2d9a` · Node/Python Function 유지)

**성공 기준**

- **즉시(충족):** subject/envelope/wire 불변 · workspace `cargo test`/`clippy` · platform Deployment Rust cutover(memory/control/compliance 포함) · Object Store 트랙 비포함 · Admin UI/테넌트 createAgent 유지  
- **후속 없음(본 마일스톤):** Function live canary **실행** · orch Rust Function 이미지/cutover = **won't-do** · memory live Pooler/S3 **완료**

---

## 미결정

- ~~**메모리 본구현**(store/embed UPSERT · consolidate · graph write)~~ — **완료**(2026-11-29 · RecordingClient) · ~~live sqlx/Pooler DSN~~ **완료**(2026-12-01 · `SqlxClient` + k8s `AURA_DATABASE_*` · `check-memory-live-pooler-s3.sh`)
- ~~활성 임베딩 모델·version·dims(N) 실값~~ — **M1 고정** (`BAAI/bge-m3`/`1`/`1024` · [`deploy/docs/memory-embedding-active.md`](deploy/docs/memory-embedding-active.md))
- ~~Gateway SSE soft-skip / Chat UI 선행~~ — **live SSE PASS**(2026-11-29) · Chat UI prod 셸 착수 완료
- iterative_scan만으로 충분한지 vs T1/T2 승격 — **M1 픽스처 PASS**(공유+iterative_scan 유지; T1/T2=실패·KPI 시에만)
- 그래프 `per_hop_limit` / `supernode_degree_cap` 운영 튜닝 — **M1 수치 고정**([`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md)) → **M4 부하 후 조정**
- async 콜드스타트 p95 확정 수치 — **M0 측정 후**
- ~~sync RPC 상한 스케일(HPA 메트릭: CPU vs RPS)~~ — **확정(2026-12-02):** Core queue-group=`aura-nats-rpc-bridge` **in-flight** → KEDA **`metrics-api`** · `minReplicaCount≥2` · Prometheus 불필요 · mcp/recall/resolve는 축 분리([ARCHITECTURE.md](ARCHITECTURE.md) §3.3·§4.2 · [`services/nats-rpc-bridge/DESIGN.md`](services/nats-rpc-bridge/DESIGN.md))
- ~~Object store **아카이브 Parquet 경로가 번들/`content_ref`와 버킷 공유인지**~~ — **M2 고정:** 동일 `aura-content` 버킷 · prefix 분리(`refs/` vs `archive/` vs `bundles/`); Barman=`aura-pg` 비공유 ([`object-store-content-ref.md`](deploy/docs/object-store-content-ref.md)). ~~GC 설계~~ **고정** ([`object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md)) · 아카이브·GC 본구현=M4
- short_term/episodic/audit 핫 일수 운영 튜닝 — M1 정책 수립 → M4 부하 후 조정
- NATS account 격리 — **출시 후**
- 테넌트 rate/burst/inflight·플랜 tier 최종 숫자 — **M3 DESIGN**(기능은 M3 필수) · **Admin UI에서 한도 수정**은 M6.2 후보 `[~]` (조회·리셋과 분리)
- F1 테넌트 subject 샤딩 — **M3 노이지 픽스처 후**
- ~~gVisor vs Kata 최종 선택~~ — **M3 고정:** 기본=`gvisor`(`runsc`) · 고위험=`kata` ([`mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md)); 라이브 apply·실측=후속
- sync 연쇄 p95 최종(1s vs 2s) — **M0 측정**
- ~~RPO/RTO **드릴 실측으로 초안 교체**~~ — **M4 확정:** 예산 **RPO ≤ 5m · RTO ≤ 1h**(lab-1 ≈3.2s/3.1s 충족) · [`pg-pitr-drill.md`](deploy/docs/pg-pitr-drill.md). ~~CNPG/Barman 스케일 재드릴=M5~~ → **M5 캘린더** [`pg-pitr-drill-calendar.md`](deploy/docs/pg-pitr-drill-calendar.md) (cluster 드릴은 슬롯·Barman live 시)
- ~~암호화 키 KMS 제품~~ — **폐기(2026-12-28):** OpenBao Transit 철회 · 저장 암호화는 인프라 계층(§9.3). 외부 고객이 자기 키로 데이터를 통제하길 원하면 테넌트 단위 봉투 암호화(관리형 KMS)를 그때 검토
- **온디맨드 memory tool** — 턴 시작 inject(요약 슬롯)만 존재. Agent가 유형별 재질의·item 상세를 tool로 보는 경로 미정. 후보: 플랫폼 내장/서명 MCP → NATS `aura.rpc.memory.recall` 재호출 또는 `memory.get`(예산·원문 덤프 금지는 inject와 동일) · **테넌트 번들/MCP의 PG 직접 SELECT 금지** · `mcp_invoke` PG 금지 유지. 마일스톤 배정=후속(M3.5+/M4 후보)
- ~~외부 RAG를 플랫폼 엔진으로 내장할지~~ — **고정(2026-11-29):** 외부 RAG=제3자 MCP 다수 옵트인 · 카탈로그 [`external_rags/`](external_rags/) · 계약 [`deploy/docs/external-rag-mcp.md`](deploy/docs/external-rag-mcp.md) · recall 비대체
- ~~**Opik (LLM Agent 관측)**~~ — **Phoenix로 확정(2026-12-23)** · [`agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md). **잔여 미정:** 인젝터 채널·배치 수치(랩 실측). opt-in = `tenant_meta.capture_content`(2026-12-23). Phoenix PG 연결 경로는 transaction Pooler로 확정(2026-12-23 실측)
- **LLM 추론 런타임 KEDA 스케일** — **방향 고정(2026-12-02):** vLLM · SGLang · ollama 등 엔진의 **대기 요청수**(waiting/queued request count · 예: vLLM `num_requests_waiting`)를 KEDA 트리거로 상한 스케일. 노출은 엔진 메트릭/HTTP → KEDA `prometheus` 또는 `metrics-api`(엔진별). **비채택:** CPU-only를 1순위 · JetStream lag로 추론 파드 깨우기. Aura가 가중치 서빙을 제품으로 가져오지는 않음(「범위 밖」) — 랩·인접 추론 Deployment를 둘 때의 **스케일 계약**만 ROADMAP에 고정. 마일스톤·매니페스트·체크=후속 착수 시.
- **BYO Agent 백엔드 프로토콜** — **방향 고정(2026-12-14):** BYO=업계 표준만(Aura SDK 금지) · 플랫폼 공용 `agent_invoke` 어댑터로 중계(MCP=`mcp_invoke` Streamable HTTP와 대칭·완료). **확정(2026-12-21):** A2A v1.0 JSON-RPC · `aura:a2a` + `cfg.a2a_endpoint`. **미정:** OpenAI-compat 등 추가 채택 · inbound A2A 서버(P3). AG-UI는 Chat↔Gateway 유지(BYO 백엔드 후보 아님). 브리지 직행·sidecar 기본·LLM Gateway 흡수=비채택.

---

## 범위 밖 (초기)

LLM **가중치** 서빙/vLLM·SGLang 등 **엔진 제품화·운영 SoR** (Aura Function은 LLM Gateway만 호출). 다만 랩/인접으로 추론 Deployment를 둘 때의 스케일 = **KEDA + 대기 요청수**(위 미결정). 헬프데스크 FSM/옴니채널, path-graph/VFS 통째 이식. (Chat UI 제품 SPA=`deploy/docs/chat-ui.md` · Admin Chat 탭은 계속 비채택)  
범위 **안**: LLM Gateway, Parquet 아카이브, 샌드박스, mTLS, DLQ, PG HA, GDPR erase.
