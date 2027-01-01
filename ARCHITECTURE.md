# ARCHITECTURE.md

Aura의 **컴포넌트 간 계약**과 그 계약을 구현하는 **인터페이스 형태**다. 일정은 [ROADMAP.md](ROADMAP.md). 컴포넌트 내부 설계는 해당 폴더의 `DESIGN.md`(코드 진입 시 생성).

제품: **Agent + MCP Serverless Runtime** (헬프데스크 CRM 아님). 참고만 — 계승 금지: 로컬 `aura_old`, [yoosungung/agent-runtime](https://github.com/yoosungung/agent-runtime).

---

## 1. 계약사항

1. **NATS 단일 백본.** MSA 통신은 NATS만 한다. 서비스 간 HTTP/gRPC를 두지 않는다. Redis Pub/Sub·별도 사이드카 큐를 도입하지 않는다. (예외: `svc-control` 관리 API, Gateway↔클라이언트 **AG-UI**(SSE/WebSocket) 브리지, 테넌트 MCP Streamable HTTP 경계, 제3자 **A2A** 에이전트 경계(#21), LLM Gateway HTTP→설정된 모델 공급자와 Nopsy `nopsy-gateway`(#23).)
2. **실행 삼원화 (Fission + Core 스트림).** 프레임워크는 Fission이다. OpenFaaS·bare KEDA Deployment **폴백 없음**.
   - **비동기 파이프라인** (`aura.tasks.*`): **`agent_invoke` / `mcp_invoke` async**는 공용 **`aura-nats-task-bridge`**(JetStream pull → Fission Router · runtime→Function). 도메인 handler는 브리지에 두지 않는다. 이미지별 MQT 금지. nodejs/python Environment는 런타임×계급 공용(`aura-nodejs-async` / `aura-python-async`, `poolmgr`, `poolsize ≥ 1`). **`runtime=custom`은 Package·Environment·specialize 없는 Fission container executor 이미지**다. 브리지는 payload `function` 접두사 allowlist만 Router로 넘긴다. async container `MinScale=0` 허용. **`memory.capture` · `compliance.erase`**는 ns `aura` **Deployment** JetStream pull([`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md)). **memory batch**(ttl/archive/object_gc)는 **CronJob one-shot**(상시 파드 없음 · consolidate **유형 승격 퇴역** · [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md) · [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md)).
   - **동기 RPC** (`aura.rpc.*`): NATS Core Request-Reply. **구독은 공용 `aura-nats-rpc-bridge`만**(replicas ≥ 2). 브리지는 handler를 실행하지 않는다. **`aura.rpc.mcp.tool`** → Fission **router-internal**(`POST /fission-function/<name>`, 기본 `:8889`) · `runtime`→Function(기본 nodejs) · custom 접두사 `aura-mcp-invoke-rpc-`. nodejs/python Sync Environment=`aura-nodejs-sync` / `aura-python-sync` (**`poolmgr`**, `poolsize ≥ 2`). **`aura.rpc.memory.recall` / `aura.rpc.control.resolve`** → ns `aura` **Deployment Service HTTP**(목표 replicas≥2 · **lab=1**) — Fission Function 아님([`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md)). 서비스별 NATS 직접 구독·`*-rr` 복원 **금지**. Core RR은 scale-to-zero와 **함께 쓰지 않는다**.
   - **실시간 스트림** (`aura.stream.*`): NATS **Core** pub/sub. 페이로드는 **AG-UI 이벤트 + 단조 `seq`**(B+). JetStream에 넣지 않음(토큰 유실 가능). Gateway는 per-run **ring buffer**로 `after_seq` replay를 제공한다(완벽 보장 아님). 완료의 정본은 `aura.events.agent.invoke.done` / error다(§1 #13 · §3.5).
   - **런 제어 업링크** (`aura.control.<run_id>`): NATS **Core** pub/sub. Gateway→실행 중 `agent_invoke`만. cancel · HITL resume · frontend tool result · A2UI action. **exact subject** · 와일드카드 금지. JetStream 금지(요청성·단기). rpc-bridge 경로 아님.
3. **단일 PostgreSQL + 필수 Connection Pooler.** 관계형 + pgvector + BM25(전문) + 그래프 엣지를 한 클러스터 ACID로 다룬다. 메모리 전용 외부 DB를 두지 않는다. 임베딩 인덱스는 **`halfvec` + `(model, version)` LIST 파티션** 패턴만 쓴다(§6.2.1). 차원 미지정 컬럼에 HNSW를 직접 걸지 않는다. FaaS/런타임 파드는 PG에 **직접 붙지 않고** **CloudNativePG `Pooler`**(transaction)만 경유한다(§2.1). standalone PgBouncer는 CNPG 미도입 폴백만.
4. **RLS 테넌트 GUC는 트랜잭션 로컬만.** `SELECT set_config('app.tenant_id', $1, true)` (세 번째 인자 `is_local = true`)만 허용한다. 세션 수명 `SET`/`set_config(..., false)` 금지 — transaction pooling에서 커넥션 재사용 시 테넌트 오염을 막는다.
5. **`svc-memory`가 메모리 PG 유일 쓰기 소유자.** `memory_items`·`memory_topic_summaries`·임베딩/BM25 문서·`memory_nodes`/`memory_edges`·메모리 감사에 INSERT/UPDATE/DELETE 하는 프로세스는 `svc-memory` **persist/store/graph/embed 모듈**뿐이다. capture는 오케스트레이션만 하고 SQL을 인라인하지 않는다.
6. **`svc-control`이 컨트롤 메타 유일 쓰기 소유자.** `source_meta`/`user_meta`/`user_meta_items`/테넌트·**ACL/membership**(유저·그룹·agent 가시성·MCP grant·오버레이 공개 범위) 등 메타 쓰기는 `svc-control`만. 런타임 Function은 resolve **read**만. **AuthN(로그인/OIDC)은 엣지 분리** — Gateway/`control-admin`에 IdP 클라이언트 내장 금지; 서비스는 `verify_principal` → `Principal{tenant_id,principal_id}`만 소비. repo 기본 AuthN=`local`(PG `local_auth_credentials`+bcrypt · `aura-auth`); 실고객 SSO=`oidc`(고객 IdP) — [`deploy/docs/chat-authn-edge.md`](deploy/docs/chat-authn-edge.md) · [`deploy/docs/chat-identity-acl.md`](deploy/docs/chat-identity-acl.md).
7. **4유형 메모리 (topic LTM).** `short_term` / `episodic` / `long_term` / `semantic` ENUM·LIST 파티션은 유지하되 의미는 topic 계층이다: `short_term`=세션 활성 topic 스냅샷(embed 금지) · `episodic`=topic 누적 서사 · `long_term`=원자 사실 · `semantic` 정본=`memory_nodes`/`memory_edges`(item은 파생 verbalization). 유사도만으로 유형을 바꾸지 않는다. CronJob 승격 사다리 금지(§5 · [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md)).
8. **메모리 수명주기·파티셔닝.** `memory_items`는 **`memory_type` LIST(+ 단기 유형은 `created_at` RANGE)** 로 물리 분리한다. `memory_audit`는 **`created_at` RANGE(월)** 파티션이다. `short_term`은 내구 HNSW에 넣지 않으며 파티션 DROP/TTL로 제거한다. Soft delete(`valid_until`)만으로 단기·에피소딕 대량을 방치하지 않는다(§6.2.2). 콜드 에피소딕은 Object Storage(Parquet 등) 아카이브 후 파티션 DROP.
9. **메모리 파이프라인.** capture(인라인 topic-summarize→triple→**persist** items+graph→embed) → retrieve. 유형 승격 consolidate CronJob **퇴역**. 배치 TTL/archive/object_gc는 CronJob 유지. Agent는 `aura.rpc.memory.recall`만 사용하고, 원문 전량을 프롬프트에 덤프하지 않는다([`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md)).
10. **Zero Direct Write (런타임).** `agent_invoke` / `mcp_invoke`는 도메인 메모리를 PG에 쓰지 않는다 — NATS 태스크만 발행. `memory_capture`는 JetStream 핸들러로서 **persist 모듈만** 경유해 쓴다(capture 파일 인라인 SQL 금지). 세션 체크포인트 등 런타임 예외 테이블은 §6에 명시한 것만 허용한다. 테넌트 코드가 도는 파드에는 테이블 소유자의 DB 계정을 두지 않는다 — 예외 테이블만 쓰는 전용 계정을 쓴다.
11. **번들 계약.** invoke payload는 식별자만 담는다. 코드·config는 `svc-control` resolve로 얻는다. factory 시그니처는 `(cfg, secrets) -> instance` (하위호환 zero-arg·1-arg 허용). **func-env 권위는 `source_meta.runtime`**(nodejs|python|custom; 기본 nodejs) — `svc-control`만 쓰기. 메시지 `runtime`은 Gateway 스탬프일 뿐이며 Function·이미지는 resolve로 재검증한다. `runtime=custom`일 때 Router 이름은 **`source_meta.function`**(entrypoint와 분리)이며 Gateway는 resolve의 그 값을 payload `function`으로 스탬프한다. 클라이언트가 `runtime`/`function`을 만들지 않는다. `user_meta`/`cfg`에 runtime·function을 두지 않는다. **nodejs/python 테넌트 번들**은 Garage 객체 1개 = **소스 zip(멀티파일)** 또는 하위호환 단일 소스 파일. `entrypoint`=`path/to/module:attr`(zip 루트 기준, 확장자 생략) · zip 안 상대 import/require 허용 · `node_modules`/site-packages 업로드 금지(공유 Function deps만). 상세: [`deploy/docs/tenant-bundle-scaffold.md`](deploy/docs/tenant-bundle-scaffold.md).
12. **MCP 대칭 · 오버레이(`user_meta` + `user_meta_items`).** agent→mcp는 NATS Request-Reply다. Aura 컴포넌트 사이에는 MCP 프로토콜을 두지 않는다. 제3자 MCP의 Streamable HTTP는 `mcp_invoke` Function 안에서만 연다. 공유 Function은 `cfg.mcp_endpoint`면 그 HTTP를, `module.path:attr`이면서 `sig_uri`와 checksum이 맞으면 `factory(cfg, secrets)`를 호출한다. 둘 다 없으면 `mcp_backend_missing`이다. 미서명 번들은 공유 풀에 로드하지 않는다. **MCP 입력 항목 · 오버레이**: 번들이 `source_meta.inputs`(이름·type·secret·required·`user_editable`)로 필요한 값을 선언하고 관리자 기본값(`config`·`secret_refs`)을 함께 등록한다. 오버레이 헤더 `user_meta`(`id`, `source_meta_id`, `principal_id`, `visibility`=`private|group|tenant`, `owner_principal`, `group_id`)와 하위 키·값 `user_meta_items`(`overlay_id`, `key`, `value | user_secret_id | secret_ref`)로 옵션·시크릿 참조를 항목 단위로 덮어쓴다(기존 `user_meta.config`·`secrets_ref`·`control_input_bindings` 대체). 실행 시 **`overlay_id` 지정이면** 번들 공개 범위 + 오버레이 공개 범위를 모두 검사한 뒤 `user_meta_items` → 번들 기본값 순으로 값을 고르고, **`overlay_id` 미지정이면** 번들 공개 범위만 검사하고 번들 기본값만 쓴다 — [`deploy/docs/bundle-inputs-user-secrets.md`](deploy/docs/bundle-inputs-user-secrets.md). **외부 RAG**(벡터·GraphRAG 등)는 이 제3자 MCP로만 붙이며 다수 등록을 허용한다 — 턴 시작 inject/`aura.rpc.memory.recall`을 대체하지 않는다([`deploy/docs/external-rag-mcp.md`](deploy/docs/external-rag-mcp.md) · [`external_rags/`](external_rags/)).
13. **Agent UX = AG-UI 풀스택(B+) · 양방향.** 대화형 `agent_invoke`는 `aura.stream.<run_id>`(NATS Core)에 **AG-UI 이벤트**를 직접 publish한다(`RUN_*` · `TEXT_MESSAGE_{START,CONTENT,END}` · `TOOL_CALL_{START,ARGS,END,RESULT}` · `CUSTOM` · `STATE_SNAPSHOT` + 단조 `seq`). Gateway는 **검증·pass-through**만 하고(레거시 Aura 프레임은 이행기 번역), per-run buffer로 `after_seq` replay를 제공한다. 업링크(cancel · HITL · frontend tool result · A2UI action)는 소유 principal만 · exact **`aura.control.<run_id>`**. **`run_id`는 Gateway 발급.** invoke HTTP는 Aura **202 + SSE/WS**가 SoR(Fair Queue·콜드스타트); AG-UI `RunAgentInput` 필드(`messages`/`tools`/`context`/`state`/`forwardedProps`)는 호환 normalize하며 단일 POST 즉시 SSE façade는 **non-SoR 선택**. GenUI는 **A2UI**를 `CUSTOM name=a2ui`로 · Chat catalog 밖 거부. 제품 대화면: [`deploy/docs/chat-ui.md`](deploy/docs/chat-ui.md). **Chat History 목록·이름·요약**은 `svc-memory` `memory_chat_sessions`, **대화 원문**은 `memory_chat_messages`(텍스트+턴 조각 `parts`=text·tool-call·a2ui — `agent_invoke` 핸들러가 번들 밖 AG-UI 발행 경로에서 축약 · capture TX 적재 · AG-UI 이벤트 로그 아님); UI hydrate=원문을 라이브 렌더러로 복원(A2UI 보기 전용 · 없으면 요약+최근 턴); HITL/그래프 resume=`agent_checkpoints`([`deploy/docs/chat-history-memory.md`](deploy/docs/chat-history-memory.md)). 배포 전 ephemeral 빌더 테스트 턴은 평가 턴과 같이 Chat History·memory capture에 남기지 않는다.
14. **멀티테넌트 HNSW는 post-filter 함정을 계약으로 막는다.** 공유 `model_key` HNSW에서 `tenant_id` 필터만 걸고 전역 Top-K를 자르면 소형 테넌트 Recall이 0에 수렴할 수 있다. recall 트랜잭션은 **pgvector 0.8+ `hnsw.iterative_scan`을 켠 상태**에서 테넌트 조건과 ANN을 함께 평가한다(§6.2.3). M1에서 왜곡 테넌트 픽스처로 검증하고, 실패 시 테넌트 해시/대형 테넌트 분리 파티션으로 승격한다.
15. **그래프 순회는 방어적으로만.** `memory_edges` 1–2홉은 **유효 엣지만**, **출·입 방향 인덱스**, **홉/팬아웃 LIMIT**, **visited 사이클 방지**, **슈퍼노드 차수 캡**을 지킨다(§6.2.4). 무제한 재귀·무제한 JOIN 금지.
16. **테넌트 Fair Queue / Rate Limit은 출시 전 필수.** NATS Account 격리와 무관하게, 공유 `AURA_TASKS`에 대한 **Gateway 진입 제어**(테넌트별 Token Bucket + 동시 실행 상한)를 둔다(§2.2). 한 테넌트의 대량 `agent.invoke`가 다른 테넌트를 기아(starvation)에 빠뜨리면 안 된다.
17. **보안·비용·컴플라이언스 최소선(§9).** 테넌트 코드 샌드박스·Egress 격리, NATS mTLS·시크릿 마스킹·단기 캐시, GDPR 잊힐 권리(원본 직접 삭제+잔여 검증+복구 뒤 재파기)·인프라 계층 저장 암호화, **중앙 LLM Gateway**, 동기 경로 Warm Pool SLA, PG HA/DR 수치, JetStream **MaxDeliver+DLQ** — 출시 전 로드맵에 포함한다. **에이전트 관측**은 각 컴포넌트가 NATS Core(`aura.otel.traces`, JetStream 미사용)로 스팬 배치를 발행해 Rust 인젝터(`aura-otlp-ingester`)가 Phoenix 스키마에 벌크 적재하고(실행 메시지의 `traceparent` 헤더 전파와 분리 · Collector 없음), Phoenix는 플랫폼 ops 전용 UI(스팬 비수신 · 내장 보존 삭제 비활성 · 기본 1대)이며, 데이터셋·실험·평가 점수 쓰기는 Phoenix 실험 기능의 확장이고, 프롬프트·응답 원문은 테넌트 opt-in일 때만 기록한다(§9.9).
18. **공유 agent Function, 에이전트별 cfg.** `aura-agent-invoke` / `aura-agent-invoke-py`는 하나다. 차이는 resolve된 `cfg`(`system_prompt`, `model`, MCP `tools` allowlist, `sub_agents` 참조)다. 서브에이전트는 같은 `run_id`·같은 Function에서 깊이 2까지이고, `token` / `tool.*` 프레임에 `agent` 이름을 싣는다. payload에 스펙을 넣지 않는다. 코드 선별은 #11이다.
19. **에이전트의 MCP 버전은 생성 시 고정(pinned).** `cfg.tools[]`는 `{server, version}`을 **정확한 버전**으로 담고, `source_meta.config` 불변(§6.1.1)에 따라 그 에이전트 version이 사는 동안 바뀌지 않는다. `latest`·범위 지정 같은 floating 참조는 두지 않는다 — 같은 agent `(name, version)`은 언제 실행해도 같은 도구 코드를 부른다(재현성·감사). **대가:** 사용자는 버전을 모른 채 MCP를 이름으로 고르므로, 같은 구성으로 보이는 두 에이전트가 서로 다른 MCP 버전에 묶여 다르게 동작할 수 있다. 새 MCP 버전은 기존 에이전트에 반영되지 않는다(새 agent version 필요). **고정된 버전은 retire를 막는다** — active·non-ephemeral 에이전트가 `cfg.tools`(MCP)나 `cfg.sub_agents`(agent)로 그 `(name, version)`을 고정하고 있으면 retire는 `409 source_in_use { dependents }`다(platform 행은 전 테넌트를 본다). 관리자만 `force`로 넘길 수 있고, 그때 MCP는 그 서버의 툴이 0개가 된 채 턴이 진행되며(`agent_invoke` list 실패 규칙) 서브에이전트는 `sub_agent_not_active`다 — [`deploy/docs/bundle-identity.md`](deploy/docs/bundle-identity.md) §6. 이 차이를 사용자에게 드러내는 것은 Chat 쪽 책임이다 — [`deploy/docs/chat-ui.md`](deploy/docs/chat-ui.md) §MCP 버전 고정.
20. **번들 정체성 = 이름.** `(tenant_id, kind, name)`은 번들 하나의 버전 묶음이다(별도 계보 id 없음). 같은 이름의 새 행은 그 번들의 새 버전뿐이며 **소유자만** 올린다 — agent=`config.owner_principal_id`(다르면 `409 name_taken`) · mcp=테넌트. 오버레이(`user_meta` + `user_meta_items`)는 **버전(`source_meta.id`) 기준**이다 — 입력 정의와 오버레이 항목이 같은 버전에 묶여 버전 간 항목 계약을 비교하지 않으며, 에이전트는 `cfg.tools[]`에 `{server, version, overlay_id?}`로 참조한다. 빌더는 표시 이름(`config.display_name`)과 식별자(slug `name`)를 분리한다 — [`deploy/docs/bundle-identity.md`](deploy/docs/bundle-identity.md).
21. **A2A 대칭.** Aura 에이전트끼리(서브에이전트 포함)는 #18의 같은 Function·NATS다 — Aura 컴포넌트 사이에 A2A를 두지 않는다. 제3자 에이전트는 **A2A v1.0 JSON-RPC**로만 붙이며 HTTP는 `agent_invoke` Function 안에서만 연다. 등록은 `entrypoint=aura:a2a` + `cfg.a2a_endpoint`(agent only · 업로드 없음)이고 루트 또는 `cfg.sub_agents` 참조로 실행한다(깊이·순환 규칙 동일). 원격 이벤트는 `aura.stream`의 AG-UI로 번역하고 완료 정본은 `aura.events.agent.invoke.*` 그대로다. cancel은 `CancelTask`로 전달한다. 원격 에이전트는 자기 LLM을 쓰며 LLM Gateway에 A2A를 흡수하지 않는다. 브리지에 A2A 로직을 두지 않는다. Aura 에이전트를 A2A 서버로 노출(inbound)하는 것은 미결정이다([`deploy/docs/agent-a2a.md`](deploy/docs/agent-a2a.md)).
22. **도구 실행 승인(HITL)은 플랫폼이 강제한다.** MCP 도구별 실행 모드(`auto` / `required` / `deny`)는 에이전트 밖의 정책(`control_tool_policies` — 플랫폼·테넌트, `svc-control`만 쓰기)이 정하고, 에이전트 `cfg`는 **조이기만** 한다. 유효 모드는 가장 엄격한 값이며 미등록 도구는 `auto`, 정책 **조회 실패는 거부**다. 게이트는 `agent_invoke`의 플랫폼 MCP 호출 경로(1차)와 `mcp_invoke`(2차)에 둔다. 사람의 결정은 Gateway가 받아 **인자 해시에 결속된 단기 서명 증명**(Ed25519 · 비밀키=Gateway만)으로 만들고, `mcp_invoke`는 실제 인자로 이를 검증한다. 거부·타임아웃은 런 오류가 아니라 도구 결과다. 요청·결정·만료는 `aura.events.agent.hitl.*`로 발행하고 `svc-control`이 `control_audit`에 남긴다 — [`deploy/docs/hitl-approval.md`](deploy/docs/hitl-approval.md).
23. **LLM 파이프라인 공유 crate.** Aura LLM Gateway와 Nopsy `nopsy-gateway`는 바이너리를 합치지 않는다. 가드레일·응답 캐시 구현은 Nopsy 저장소의 `nopsy-guardrail`·`nopsy-cache`를 소비하고, trait는 `nopsy-common`이다. Aura는 `nopsy-route`를 소비하지 않고 `ModelRouter`·`EndpointRouter`를 직접 구현한다. Aura는 Nopsy가 없어도(`aura only`) 외부 API를 호출하고, Nopsy는 Aura가 없어도(`nopsy only`) 동작한다. `aura + nopsy`에서 Function 트래픽의 앞문은 Aura이고, Aura가 PII Vault 왕복·ML 분류·응답 캐시를 소유한다. Aura는 테넌트마다 Nopsy VirtualKey와 이미 고른 실제 모델 이름을 넘긴다. 매핑이 없으면 `403`이다. Nopsy로 갈 때 `Cache-Control: no-store`를 보낸다. Nopsy는 그 홉에서도 VirtualKey·쿼터·입력 가드레일 검사를 유지하고, 홉 키는 Vault 가명화·복원과 ML을 생략한다. Aura 캐시는 `nopsy-cache` 프로파일 `aura`(현행 exact-match 전부)와 Valkey L2를 쓰며 L3는 켜지 않는다. `providers[]` Fallback·circuit은 1단 다음 Aura가 소유하고, `408`·`429` 외 `4xx`는 폴백하지 않는다. 2단은 지금 시도하는 URL만 고른다. `chat`과 `embeddings`는 같은 홉이다. 인증·테넌트 rate·circuit·`$` 예산·Phoenix 스팬은 Aura에 남긴다. 형태는 §9.4. 홉 스키마 정본은 Nopsy `ARCHITECTURE.md` §3.13.

### 이것만은 하지 말 것

- OpenFaaS로 Fission을 대체하지 말 것. **memory/control-resolve/compliance-erase**만 플랫폼 Deployment hardcode 허용([`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md)); agent/mcp async는 task-bridge+Fission 유지.
- **`aura-nats-rpc-bridge` 또는 sync poolmgr(`aura-nodejs-sync` / `aura-python-sync`)를 scale-to-zero하지 말 것** — Core Request-Reply는 JetStream lag로 깨우지 못해 No Responders가 된다.
- **동일 `aura.tasks.agent.invoke` / `aura.tasks.mcp.invoke`에 언어별 MQT를 이중 구독하지 말 것** — task-bridge + `runtime` 매핑만.
- **서비스별 NATS sync 구독(`*-rr`)을 다시 두지 말 것** — NATS 구독은 공용 rpc-bridge만. recall/resolve 로직은 Service HTTP Deployment, mcp.tool 로직은 Fission Sync Function.
- 동기 RPC를 “깨우기용”으로 JetStream에 우회 적재하지 말 것 — 계약은 Core RR + 공용 브리지 + sync poolmgr Warm이다.
- **`aura.stream.*` / `aura.control.*`를 JetStream에 넣거나 완료 정본으로 쓰지 말 것** — 유실 가능한 UX·제어 채널이다. 완료·감사는 `aura.events.*`.
- **`aura.control.*`를 와일드카드로 구독하거나 rpc-bridge에 실지 말 것** — exact `aura.control.<run_id>` · 실행 중 agent만.
- **클라이언트에 레거시 Aura 프레임(`token`/`tool.*`)을 대화형 SoR로 노출하지 말 것** — 스트림·클라이언트 SoR는 AG-UI(+`seq`)다(레거시 Aura→번역은 이행기만).
- **토큰·스트림 이벤트를 JetStream에 넣지 말 것** — 유실 복구는 Gateway `after_seq` buffer뿐(완벽 replay 비보장).
- **Function/파드가 PostgreSQL 호스트·포트에 직접 연결하지 말 것** — Connection Pooler VIP만.
- **`set_config('app.tenant_id', …, false)` 또는 세션 `SET app.tenant_id` 금지** — pool 재사용 시 RLS 오염.
- **`short_term`/`episodic` 대량을 `long_term`과 동일 내구 HNSW에 섞고 Soft delete만 하지 말 것** — 파티션 DROP/아카이브로 수명을 닫는다.
- **공유 HNSW에서 `ORDER BY embedding <=> q LIMIT K` 후 애플리케이션에서 `tenant_id`만 걸러 쓰지 말 것** — iterative_scan(또는 테넌트 파티션) 없이 소형 테넌트는 0건이 된다.
- **`memory_edges`를 depth·LIMIT·visited 없이 재귀 전개하지 말 것** — 슈퍼노드에서 1–2홉 fan-out 폭발.
- **쿼터 없이 `AURA_TASKS`에 테넌트 폭주를 publish하지 말 것** — 공유 WorkQueue FIFO는 noisy neighbor에 무방비다. NATS Account를 기다리지 않는다.
- **Function에서 LLM 제공자 API를 직접 호출하지 말 것** — 중앙 LLM Gateway만(§9.4).
- **시크릿 plaintext를 로그·OTel·NATS 페이로드 감사에 남기지 말 것.**
- **관측 스팬을 JetStream(`AURA_TASKS`/`AURA_EVENTS`)에 넣거나, 테넌트 opt-in 없이 프롬프트·응답 원문을 스팬에 싣지 말 것** — 스팬은 NATS Core `aura.otel.traces`(유실 허용)로만 보내고, 실행 메시지에는 `traceparent` 헤더만 전파한다(§9.9).
- **MaxDeliver 없는 무한 재시도로 poison 메시지를 돌리지 말 것** — DLQ로 격리(§3.2·§9.7).
- agent/mcp/capture에서 `memory_*` 테이블에 직접 쓰지 말 것.
- Agent가 PG에 직접 SELECT해 recall하지 말 것 — `aura.rpc.memory.recall`만.
- **recall 응답 외 memory 원문·`content_ref` 본문을 프롬프트에 덤프하지 말 것** — 슬롯·토큰 예산은 §6.3 · [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md).
- 헬프데스크 FSM·옴니채널 게이트웨이·L0–L3 Semantic Pyramid 계약을 이 저장소에 되살리지 말 것.
- **`cfg.tools[].version`에 `latest`·범위 같은 floating 참조를 두거나, 게시된 에이전트의 MCP 버전을 조용히 갈아끼우지 말 것** — 갱신은 새 agent version으로만(§1 #19).
- **사용자 입력 바인딩을 MCP 이름으로 키잉하지 말 것** — 버전마다 입력 정의가 달라 옛 값이 바뀐 정의로 들어가고, platform·테넌트 같은 이름이 섞인다. 키는 `source_meta.id`(§1 #20).
- **에이전트마다 Fission Function을 두지 말 것** — 플랫폼 경로는 공유 `createAgent`와 resolve `cfg`다. 서브에이전트 프롬프트·툴을 부모 cfg에 인라인하지 말 것.
- **도구 승인 여부를 번들 코드·MCP `annotations`·LLM 판단에 맡기지 말 것** — 정책은 §1 #22대로 에이전트 밖에서 정하고 플랫폼이 강제한다. 에이전트 `cfg`로 `required`·`deny`를 낮추지 말 것.
- **승인 서명 키를 `agent_invoke`·`mcp_invoke`에 두지 말 것** — 번들이 같은 프로세스에서 실행된다. 검증은 공개키만. 승인 증명 없이 `required` 도구를 실행하거나, 에이전트가 보낸 인자 해시를 그대로 믿지 말 것.

### Aura Admin과 Chat의 에이전트 생성 원칙

**Admin의 범용 번들 등록 기능과 Chat의 기존 에이전트 생성 UI·UX를 함께 유지한다.** 두 화면은 같은 플랫폼을 사용하지만, 사용자가 직접 다루는 설정의 범위와 순서가 다르다.

- **Aura Admin**은 플랫폼 기본 에이전트와 개발자가 만든 ZIP 번들을 모두 등록·운영한다. 커스텀 함수는 자체 Config 키와 입력 명세를 사용할 수 있다. Chat이 사용하는 `aura:createAgent`의 폼이나 `cfg.tools[]` 구조를 모든 ZIP 번들의 필수 형식으로 강제하지 않는다. 표준 경로에서 선언한 MCP의 버전 고정 규칙(§1 #19)은 유지한다.
- **Aura Chat (`/chat/`)**에서는 사용자가 에이전트 생성 화면에서 MCP를 선택하고 그 자리에서 개인 값과 시크릿을 연결한다. 기존 화면 구성과 적용·테스트·배포 흐름을 유지한다. 설정을 입력하기 위해 에이전트를 먼저 등록하거나 별도 Overlay 화면을 방문하게 하지 않는다.
- **공통 설계**에서는 각 화면의 입력을 플랫폼의 번들·설정 모델에 연결하는 처리를 UI 내부 또는 API에서 맡는다. Overlay·Binding의 저장 단위나 실행 시 조회 방식을 변경할 때도 위 두 경로를 함께 검증한다.

**설계 검토 예시.** Chat에서 사용자가 MCP를 선택해 시크릿을 연결할 때는 아직 Agent Source ID가 없을 수 있다. 테스트 후 프롬프트를 수정하고 다시 적용하면 새 임시 버전이 생성될 수도 있다. 이때 사용자가 같은 설정을 다시 입력하지 않고 배포할 수 있어야 한다. 동시에 Admin에서는 `cfg.tools[]`가 없는 커스텀 ZIP도 자체 명세로 등록할 수 있어야 한다. 이 조건만으로 개인 설정의 저장 범위(MCP 공통 또는 Agent별)를 결정하지 않는다.

---

## 2. 토폴로지와 서비스 경계

전체 메시지·호출 흐름 다이어그램: [MESSAGE-FLOW.md](MESSAGE-FLOW.md).

```
[Client]
   │  submit task          │  AG-UI SSE/WS (하향 번역 · 상향 제어)
   ▼                       ▼
[Gateway] ──pub tasks──► NATS ◄──sub aura.stream.<run_id>── [Gateway]
              └──pub aura.control.<run_id>──► NATS ──sub── [agent_invoke]
                              │
        │ ── async AURA_TASKS (agent/mcp: task-bridge · capture/erase: Deployment · batch: CronJob) ──
        ├── aura-nats-task-bridge → agent_invoke / mcp_invoke (runtime→Function)
        │         └── agent_invoke ──pub──► aura.stream.<run_id> (Core, 유실 허용)
        │         └── agent_invoke ──sub──► aura.control.<run_id> (cancel/HITL/tool_result)
        ├── memory_capture   (Deployment JetStream · topic LTM persist)
        ├── memory batch     (CronJob one-shot · ttl/archive/object_gc)
        ├── compliance.erase (별도 Deployment)
        │
        │ ── sync aura.rpc.* (Core RR → aura-nats-rpc-bridge → Service HTTP | Fission mcp) ──
        ├── aura-memory-recall      (Deployment Service)
        ├── aura-mcp-invoke-rpc     (poolmgr sync)
        └── aura-control-resolve    (Deployment Service)
                │
                ▼
   Connection Pooler → PostgreSQL 16+
```

| 컴포넌트 | 역할 | 실행 계급 | PG |
|----------|------|-----------|-----|
| **Gateway** | 태스크 **쿼터 검사·resolve `runtime` 스탬프 후** publish; `aura.stream`→**AG-UI** 번역; 업링크→`aura.control.<run_id>` · **ns `aura`** | 상시 ≥2 | 없음(쿼터 상태는 NATS KV 등, §2.2) |
| **`aura-nats-task-bridge`** | `aura.tasks.agent.invoke` / `mcp.invoke` JetStream pull → `runtime`→Function → Fission Router · resp/error · **ns `aura`** · `TASK_MAX_INFLIGHT`(기본 32, HOL 금지) · **AckWait≥150s** + `working()` heartbeat | Bridge **replicas≥2** · Function KEDA lag · **min=0** | 없음 |
| **`aura-nats-rpc-bridge`** | `aura.rpc.*` queue-group 구독 → Fission Router/Service HTTP 중계 · in-flight `metrics-api` · **ns `aura`** | 상시 ≥2 · KEDA **metrics-api** 상한 | 없음 |
| `agent_invoke` | 턴 실행; recall/mcp/resolve RPC; **스트림 프레임 publish**; **`aura.control.<run_id>` 구독**(cancel/HITL); capture; done/error | **async** task-bridge (0 허용) | 체크포인트만 (**Pooler**) |
| `mcp_invoke` (task) | 비동기 MCP 작업 | **async** task-bridge (0 허용) | 없음 |
| `mcp_invoke` (rpc) | `aura.rpc.mcp.tool` → Function `aura-mcp-invoke-rpc` | **sync** poolmgr Warm | 없음 |
| `memory_capture` | topic-summarize→triple→persist→embed · done/error | **async** Deployment JetStream (lab replicas=1) | 메모리 **쓰기**(persist 모듈) → **Pooler** |
| `svc-memory` batch | ttl/archive/object_gc | **CronJob** one-shot (`aura/memory-batch`) | 메모리 **쓰기**/DDL → **Pooler** |
| `svc-memory` recall | hybrid Top-K → Service `aura-memory-recall` | **sync** Deployment (lab replicas=1 · 목표≥2) | 메모리 SELECT → **Pooler** |
| `svc-control` + resolve | 메타 쓰기(HTTP); `aura.rpc.control.resolve` → Service `aura-control-resolve` | 관리 HTTP + **sync** Deployment (lab replicas=1 · 목표≥2) | 컨트롤 메타 **유일 쓰기** → **Pooler** |
| `compliance.erase` | 개인정보 파기 + 잔여 보고 | **async** **별도** Deployment (memory 파드 금지) | Pooler · `refs/` · JetStream 메시지 · 개인 시크릿 삭제 |
| **`aura-control-admin`** | ops 관리 HTTP (`/v1/sources`·bundles·overlays·`/v1/audit`) · **ns `aura`** · Admin UI 전용 · Phase 2 quota는 NATS RR로 Gateway만 호출(KV 직접 금지) · `aura.events.agent.hitl.*` durable `aura_control_hitl_audit` → `control_audit`(§9.8) | 상시 ≥2 | 컨트롤 메타 쓰기 + `control_audit` → **Pooler**; RustFS GetObject(activate checksum) |
| **Admin UI** | 플랫폼 ops 콘솔(소스·번들·overlay·audit). Chat **기능/탭**·테넌트 self-serve **비범위** · ops→Gateway HTTP 금지 | Vite SPA → `aura-control-admin`만 | 없음(API 경유) |
| **Chat UI** | Aura Chat · **갤러리+CreateAgent 빌더**+대화 · Gateway **AG-UI**(+A2UI) · nginx `/chat/` bake · AuthN=엣지 · AuthZ=control ACL · History=`memory_chat_sessions` · secrets=**프로필 개인 시크릿(write-only)+MCP 입력 바인딩**만(번들 입력 항목·공통 시크릿=Admin) | Vite SPA → Gateway + control-admin `/v1` (+엣지 AuthN) | 없음 |
| **Connection Pooler** | FaaS fan-out ↔ PG `max_connections` 완충 | 상시 | **CloudNativePG `Pooler`**, **transaction** 모드 |

### 2.1 Connection Pooler · RLS GUC

Fission이 KEDA로 수십~수백 파드로 늘 때 각 프로세스가 PG에 붙으면 `max_connections` 고갈과, 세션 GUC가 붙은 채 커넥션이 풀에 반환되어 **테넌트 오염**이 난다. 그래서 Pooler는 토폴로지 **필수 계층**이다.

| 규칙 | 내용 |
|------|------|
| 제품 | **CloudNativePG `Pooler`** (`spec.pgbouncer.poolMode: transaction`). 앱 DSN 호스트는 **pooler Service DNS만** (예: `aura-pg-pooler.aura.svc.cluster.local`). standalone PgBouncer는 CNPG 미도입 폴백만. |
| 모드 | **transaction pooling** 기본. session pooling을 RLS+GUC 경로에 쓰지 않는다. |
| 테넌트 바인딩 | 매 요청/트랜잭션 시작: `SELECT set_config('app.tenant_id', $1, true);` 후 쿼리. `is_local=true` → COMMIT/ROLLBACK 시 GUC 해제. |
| 금지 | Function → PG Pod IP/직접 포트·primary Service; `SET app.tenant_id = ...`; `set_config(..., false)`; 요청 간 커넥션에 테넌트 상태 의존 |
| 클라이언트 | 짧은 트랜잭션; 트랜잭션 밖 prepared statement·세션 advisory lock에 의존하지 않음(transaction pool 제약). 필요 시 DESIGN에 예외를 명시. |

### 2.2 Noisy Neighbor · 테넌트 Fair Queue / Rate Limit

공유 `AURA_TASKS` WorkQueue는 기본적으로 **FIFO**다. NATS Account 격리(§9, 출시 후) 전까지도, 앱 계층에서 테넌트 기아를 막는다.

**집행 위치 (정본 = Gateway)**

1. 클라이언트 → Gateway 제출.
2. Gateway가 `tenant_id`에 대해 **Token Bucket**(제출 속도) + **in-flight 상한**(동시 `run_id`)을 검사.
3. 통과 시에만 `aura.tasks.agent.invoke`(및 동등 태스크) publish + `run_id` 발급.
4. 거부 시 JetStream에 넣지 않고 **429/쿼터 초과** 응답(및 선택적 `aura.stream` error 프레임).
5. `run.completed` / `aura.events.agent.invoke.done|error` 관찰 시 in-flight 감소(Gateway 또는 전용 감산 구독).

**방어 심화:** Gateway를 우회한 publish가 가능하면 `agent_invoke` 진입에서 동일 키로 쿼터를 재확인하고, 초과 시 ack 없이 재큐하지 말고 **poison/ DLQ·error 이벤트**로 종료(무한 재시도 금지). DESIGN에 우회 경로 유무를 명시한다.

**쿼터 키·상태**

| 항목 | 계약 |
|------|------|
| 키 | `tenant_id` (+ 선택 `agent` 플랜 tier) |
| 알고리즘 | **Token Bucket** (지속 rate + burst) + **max_inflight** 세마포어 |
| 상태 저장 | Gateway 레플리카 공유: **NATS JetStream KV** `aura_quota`(Gateway만 읽고 씀). 실행마다 만료 시각을 두어 해제가 유실돼도 자리가 풀린다. KV에 닿지 못하면 통과가 아니라 **503**. Redis를 **큐 대용**으로 쓰지 않는다(§1.1). |
| 수치 | 플랜별 기본값 — M3 DESIGN 고정 초안: rate **10**/s, burst **30**, inflight **20** ([`deploy/docs/gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md)) |

**Fairness**

- 버킷이 비면 해당 테넌트만 지연/거절 — 다른 테넌트 publish는 막지 않는다.
- 전역 백프레셔(워커 lag 임계) 시: Gateway는 **모든** 테넌트에 대해 비례 축소(또는 초과 테넌트만 추가 제한). 알고리즘은 DESIGN.
- **승격(F1, 선택):** 테넌트별 subject `aura.tasks.agent.invoke.<tenant_bucket>` + 워커 fair round-robin — Account 없이도 큐 단 격리. M3 SLO 미달 시 결정 로그에 채택.

**적용 범위:** 대화형 `agent.invoke` 필수. `memory.*` 내부 파이프라인은 테넌트 폭주가 Gateway invoke에서 이미 제한되므로 동일 버킷을 쓰거나 더 느슨한 내부 한도를 DESIGN에 둔다.

---

## 3. NATS 스트림과 서브젝트

### 3.1 스트림

| 스트림 | retention | subject 필터 | 용도 |
|--------|-----------|--------------|------|
| `AURA_EVENTS` | Limits, 90일 | `aura.events.>` | 감사·적재 완료·도메인 이벤트 |
| `AURA_TASKS` | WorkQueue | `aura.tasks.>` | 파이프라인·invoke 작업 |
| (없음) | Core | `aura.rpc.>` | Request-Reply (스트림에 넣지 않음) |
| (없음) | Core | `aura.stream.>` | 내부 UX 프레임 (유실 허용, JetStream 금지) → Gateway AG-UI 번역 |
| (없음) | Core | `aura.control.>` | Gateway→agent 런 제어 업링크 (exact만; JetStream 금지) |
| (없음) | Core | `aura.otel.traces` | OTLP 스팬 배치 (유실 허용, JetStream 금지) → `aura-otlp-ingester` queue group |

스트림은 Fission MQT / task-bridge consumer 생성 **전에** 존재해야 한다. MQT·브리지 메타의 `stream`·`consumer`(pull)는 아래 표와 맞춘다.

### 3.2 태스크 (WorkQueue → MQT 또는 task-bridge)

| Subject | Consumer (예) | 함수 / 경로 | resp / error subject |
|---------|---------------|-------------|----------------------|
| `aura.tasks.agent.invoke` | `aura_task_bridge_agent` | **task-bridge** → `agent_invoke` | `aura.events.agent.invoke.done` / `aura.events.agent.invoke.error` |
| `aura.tasks.mcp.invoke` | `aura_task_bridge_mcp` | **task-bridge** → `mcp_invoke` | `aura.events.mcp.invoke.done` / `aura.events.mcp.invoke.error` |
| `aura.tasks.memory.capture` | `aura_memory_capture` | Deployment → `memory_capture` (topic-summarize→triple→persist→embed) | `aura.events.memory.capture.done` / `aura.events.memory.capture.error` |
| `aura.tasks.memory.store` | — | **퇴역** (모듈 `services/memory/store` · capture persist) | — |
| `aura.tasks.memory.embed` | — | 큐 **퇴역** — capture in-process + CronJob `aura-memory-embed-cron`(매시 누락분) | `aura.events.memory.embedded` / `aura.events.memory.embed.error` |
| `aura.tasks.memory.consolidate` | — | **퇴역** (유형 승격 → capture persist 흡수 · [`memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md)) | — |
| `aura.tasks.memory.ttl` | — | **CronJob** → `aura-memory-ttl` one-shot | `aura.events.memory.ttl.done` / `aura.events.memory.ttl.error` |
| `aura.tasks.memory.archive` | — | **CronJob** → `aura-memory-archive` one-shot | `aura.events.memory.archived` / `aura.events.memory.archive.error` |
| `aura.tasks.memory.object_gc` | — | **CronJob** → `aura-memory-object-gc` one-shot | `aura.events.memory.object_gc.done` / `aura.events.memory.object_gc.error` |
| `aura.tasks.compliance.erase` | `aura_compliance_erase` | **별도** Deployment — **깨우기 신호만**(대상은 DB의 승인된 요청에서 읽음) | `aura.events.compliance.erase.done` / `.partial` / `.error` |

**memory capture / compliance.erase**: stream `AURA_TASKS` · durable consumer · JetStream Deployment — [`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md).  
**memory batch**(ttl/archive/object_gc): **CronJob only**(상시 파드 없음) — [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md). consolidate 유형 승격 **퇴역**.  
**task-bridge**(agent/mcp): 언어별 MQT 금지 — [`deploy/docs/nats-task-bridge.md`](deploy/docs/nats-task-bridge.md).

**MaxDeliver · DLQ (독약 메시지)**

| 규칙 | 내용 |
|------|------|
| `MaxDeliver` | WorkQueue consumer별 유한값(초안 **5**, DESIGN 확정). 초과 시 재전달 중단 |
| 재실행 | 외부 효과가 있는 task(agent·mcp invoke)는 **시작되지 않은 것이 확실할 때만** 다시 시도한다. 시간 초과·연결 끊김·재전달처럼 결과를 모르면 실행하지 않고 실패로 알린 뒤 DLQ로 보낸다 — [`nats-task-bridge.md`](deploy/docs/nats-task-bridge.md) «실패 분류» |
| DLQ 스트림 | `AURA_DLQ` (Limits), subject `aura.dlq.>` — 원본 subject·마지막 오류·payload 메타 복사 |
| 적재 경로 | **① 함수/미들웨어 Term** — 더 시도하지 않을 때 `AURA_DLQ` 저장을 **확인한 뒤** `Term()`/`Ack`(agent·mcp=task-bridge). JetStream 자동 이관 없음. **② Advisory 구독 비채택** |
| 격리 | poison이 워커 슬롯을 점유하며 재시도 루프하지 않음; `errorTopic`(MQT / task-bridge)과 병행·역할 분리 |
| 재처리 | 운영 Replay 도구(CLI/admin)만 — [`deploy/docs/dlq-replay.md`](deploy/docs/dlq-replay.md) · 자동 무한 replay 금지 |

### 3.3 RPC (Core Request-Reply — 상시 워밍)

`aura.rpc.>` 는 **스트림에 넣지 않는다**. 응답자는 NATS queue group 구독으로 HA한다. **KEDA JetStream MQT로 깨우지 않는다.**

| Subject | 요청자 | NATS 구독 | Target | Warm |
|---------|--------|-----------|--------|------|
| `aura.rpc.memory.recall` | `agent_invoke` | `aura-nats-rpc-bridge` (queue `aura-rpc-bridge`) | Deployment Service `aura-memory-recall` | bridge ≥2 · recall replicas ≥ 2 |
| `aura.rpc.mcp.tool` | `agent_invoke` | 동일 브리지 | Fission `aura-mcp-invoke-rpc` (+py) | bridge ≥2 · sync poolmgr `poolsize ≥ 2` |
| `aura.rpc.control.resolve` | agent/mcp Function | 동일 브리지 | Deployment Service `aura-control-resolve` | bridge ≥2 · resolve replicas ≥ 2 |
| `aura.rpc.gateway.quota` | `aura-control-admin` | 동일 브리지 | Deployment Service `aura-gateway` `POST /rpc` (peek/reset) | bridge ≥2 · gateway replicas ≥ 2 (현재 1 — 실행 상태가 파드 메모리 · [`gateway-fair-queue.md`](deploy/docs/gateway-fair-queue.md#gateway를-2대로-늘리기-전에)) |

스케일 아웃(상한): **Core queue-group 구독 Deployment(`aura-nats-rpc-bridge`)만** 프로세스 **in-flight** HTTP → KEDA **`metrics-api`**(Prometheus 불필요 · `minReplicaCount ≥ 2` · 멀티 파드 `aggregateFromKubeServiceEndpoints`+**sum**). sync HTTP 타깃(recall/resolve replicas · mcp poolmgr concurrency·requestsPerPod)은 브리지와 **축 분리**. JetStream lag/`nats-jetstream` ScaledObject·NATS message count를 RPC 경로에 연결하지 않는다. 매니페스트: [`deploy/k8s/nats-rpc-bridge/`](deploy/k8s/nats-rpc-bridge/) · [`deploy/k8s/runtime-envs/`](deploy/k8s/runtime-envs/) · hardcode [`deploy/docs/memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md).

RPC 타임아웃·페이로드 상한(기본 256KB)은 구현 시 `DESIGN.md`에 수치를 적는다. 초과 본문은 object store `content_ref`만 실는다(제품·스키마: [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md)).

### 3.4 이벤트 (Limits)

| Subject | 발행 | 의미 |
|---------|------|------|
| `aura.events.memory.capture.done` | `memory_capture` | topic+items+graph+embed 요약 |
| `aura.events.memory.candidates` | — | **deprecated** (inline capture 이전) |
| `aura.events.memory.stored` | `svc-memory` | item 적재 완료 (capture persist 내부; 단독 hop 비제품) |
| `aura.events.memory.embedded` | `svc-memory` | 임베딩 배치 완료(개수). capture의 임베딩 결과는 capture.done `payload.embedding` |
| `aura.events.memory.consolidated` | — | **deprecated** (승격 CronJob 퇴역) |
| `aura.events.agent.invoke.done` | `agent_invoke` | 턴 완료 감사(정본) |
| `aura.events.agent.hitl.requested` | `agent_invoke` | 도구 승인 요청 (인자 원문 없이 `args_sha256`) |
| `aura.events.agent.hitl.decided` | Gateway | 승인·편집·거부 결정 + 결정자 |
| `aura.events.agent.hitl.expired` | `agent_invoke` | 타임아웃·cancel |
| `aura.events.mcp.tool.approval_denied` | `mcp_invoke` | 승인 증명 2차 검증 거부 (우회 신호) |

### 3.5 실시간 스트림 · 제어 · AG-UI 풀스택 (Core — UX, B+)

대화형 턴은 Gateway가 `run_id`(UUIDv7)를 발급한다. **`aura.stream.<run_id>` 페이로드 = AG-UI 이벤트 + 단조 `seq`(1…)**. Gateway는 검증·pass-through + per-run ring buffer(`after_seq` replay). 레거시 Aura 프레임(`token`/`tool.*`/…)은 이행기만 번역한다.

| Subject | 발행 | 구독 | 의미 |
|---------|------|------|------|
| `aura.stream.<run_id>` | `agent_invoke` | Gateway | AG-UI 이벤트(+`seq`) |
| `aura.control.<run_id>` | Gateway · task-bridge(결과를 모르는 런의 `cancel`만) | `agent_invoke`(턴 중) | cancel / HITL / tool_result / a2ui.action |

**AG-UI 스트림 이벤트 (payload `type`, + 필수 `seq`)**

| `type` | 내용 |
|--------|------|
| `RUN_STARTED` | `runId`, `threadId`(=session), `agent?`, `version?` |
| `TEXT_MESSAGE_START` / `CONTENT` / `END` | 안정 `messageId` · `delta`(CONTENT) |
| `TOOL_CALL_START` / `ARGS` / `END` / `RESULT` | 안정 `toolCallId` · ARGS `delta` |
| `CUSTOM` | `name=hitl.request` \| `a2ui` (A2UI JSON) \| `tools.unavailable` (`servers[]` — 도구 목록을 못 받은 서버) \| `answer.truncated` (`tool_call` — 답이 출력 한도에서 잘림 · `true`면 도구 호출이 잘려 실행하지 않음) \| `answer.sources` (`web`·`internal`·`sources[]` — 이번 턴 도구 결과로 만든 출처 · [`chat-answer-sources.md`](deploy/docs/chat-answer-sources.md)) |
| `STATE_SNAPSHOT` | 재동기화 힌트 |
| `RUN_ERROR` / `RUN_FINISHED` | 스트림 종료; **내구 완료는** `aura.events.agent.invoke.done` / error |

**제어 업링크 (`aura.control.<run_id>` payload `type`)**

| `type` | 의미 |
|--------|------|
| `cancel` | 턴 중단 · inflight `release`와 정합 |
| `hitl.resume` | `interrupt_id` + `payload.decision`(`approve`\|`edit`\|`reject`) → agent 재개. Gateway가 `approve`/`edit`에 승인 증명 `approval`을 붙인다(§1 #22) |
| `tool_result` | frontend tool `toolCallId` + `result` |
| `a2ui.action` | A2UI surface action → agent |

규칙:

- JetStream/`AURA_EVENTS`에 토큰·제어를 쌓지 않는다. Core 유실 가능 — Gateway ring buffer + `after_seq`(SSE query/`RunAgentInput`)로 **최선** replay; 버퍼 밖은 `STATE_SNAPSHOT` 힌트만(완벽 재현 비보장). 완료·최종 문구는 done 이벤트·체크포인트.
- Gateway는 `run_id` 소유 principal만 AG-UI 구독·업링크를 인가한다. `aura.stream.*` / `aura.control.*` 와일드카드 **금지**.
- `agent_invoke`는 턴 시작 시 exact `aura.control.<run_id>`를 구독하고, cancel·HITL·tool_result·a2ui.action을 협력 처리한다. 타임아웃·거부 시 `RUN_ERROR` + `aura.events.agent.invoke.error`. 단, **도구 승인(HITL) 거부·타임아웃은 런 오류가 아니라 `TOOL_CALL_RESULT` 오류**다(§1 #22).
- `hitl.request` value는 AG-UI `Interrupt` 필드명(`id`·`reason`·`toolCallId`·`message`·`expiresAt`·`responseSchema`·`metadata`)을 쓴다. Gateway는 pass-through 중 대기 interrupt를 per-run 상태에 기록하고, 없는·만료된 interrupt의 `hitl.resume`은 `409`로 거부한다 — [`deploy/docs/hitl-approval.md`](deploy/docs/hitl-approval.md).
- 비대화형·배치 전용 invoke는 스트림을 생략할 수 있으나, **대화형 기본 경로는 스트림+AG-UI 필수**.
- Gateway wire: [`deploy/docs/gateway-sse-ws.md`](deploy/docs/gateway-sse-ws.md) · [`services/gateway/`](services/gateway/). task-bridge: [`deploy/docs/nats-task-bridge.md`](deploy/docs/nats-task-bridge.md) · [`services/agent-invoke/`](services/agent-invoke/).

---

## 4. Fission / KEDA 실행 형태

두 계급을 섞지 않는다. (Core RR + scale-to-zero는 No Responders.)

### 4.1 비동기 — JetStream Deployment / task-bridge (+ dev MQT smoke)

- **대상(Deployment JetStream)**: §3.2 `memory.capture` · `compliance.erase` — ns `aura` **Deployment**가 stream/durable로 pull → handler → resp/error. Fission MQT **아님**. 상세: [`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md).
- **대상(CronJob one-shot)**: ttl / archive / object_gc — **상시 파드 없음** · UTC 일 1회 Job이 `aura/memory-batch` 바이너리 실행. consolidate 승격 **퇴역**. [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md).
- **대상(task-bridge)**: `aura.tasks.agent.invoke` · `aura.tasks.mcp.invoke` — **`aura-nats-task-bridge`**가 JetStream pull 후 `runtime`→Function → Fission Router. 언어별 MQT 금지. Bridge **replicas≥2** + `TASK_MAX_INFLIGHT`(HOL 금지) + **AckWait≥150s**/`msg.working()`. Function 스케일=KEDA lag · **`minReplicaCount = 0` 허용**. 상세: [`deploy/docs/nats-task-bridge.md`](deploy/docs/nats-task-bridge.md).
- **스케일**: capture/compliance/recall/resolve=Deployment replicas(lab=1). batch=CronJob. agent/mcp=KEDA lag.
- **콜드스타트 SLA (async만)**: 워밍 없이 p95 **< 15s** 베이스라인(M0 측정). 대화 턴의 **체감 지연 정본이 아님**.
- **M0 샘플 (dev)**: Function/MQT `aura-tasks-smoke` — topic `aura.tasks.smoke`, pull consumer `aura_tasks_smoke`, `respTopic`=`aura.events.tasks.smoke.done`, `errorTopic`=`aura.events.tasks.smoke.error` (이름 정본은 `deploy/SETUP.md` · 제품 경로 아님).

### 4.2 동기 — Core Request-Reply + 공용 NATS→Fission 브리지

- **대상**: §3.3 `aura.rpc.*` (memory recall, mcp tool, control resolve).
- **NATS 구독**: Deployment **`aura-nats-rpc-bridge`** (replicas ≥ 2, queue-group `aura-rpc-bridge`). subject(+`runtime`)→Function 매핑 후 **Fission Router만** 호출·`msg.respond` 중계. **브리지 내부에서 도메인 handler 실행 금지.**
- **실행**: nodejs/python Sync Function은 런타임별 Environment **`aura-*-sync`** · executor **`poolmgr`** · **`poolsize ≥ 2`**. `runtime=custom`은 container executor · **`MinScale≥2`**. sync `newdeploy` MinScale 상주·서비스별 `*-rr` **금지**.
- **Core queue-group 상한 스케일**: 브리지가 `GET /metrics/json`으로 **`inflight`**(=`InflightGate`/`RPC_MAX_INFLIGHT` 축)를 노출 → KEDA **`metrics-api`** ScaledObject · **`minReplicaCount ≥ 2`**(scale-to-zero 금지) · 엔드포인트 집계 **sum**. Prometheus/`nats-jetstream` 불필요. **`aura.rpc.mcp.tool`의 Core 컨슈머도 브리지** — mcp sync Function에는 이 ScaledObject를 붙이지 않는다(poolmgr Warm 유지).
- **MQT·JetStream lag scaler 사용 금지** (RPC 경로). NATS Core에는 message-count 큐가 없다.
- **이유**: Core RR 메시지는 스트림에 쌓이지 않아 KEDA가 lag로 0→1을 트리거할 수 없다 — 브리지와 sync 풀이 상시 Warm; 상한만 in-flight로 늘린다.
- **SLA (동기 연쇄)**: recall → resolve → mcp.tool 등 **동기 홉 합** p95 **< 1~2s** (콜드 제외, Warm 전제).
- **M0 smoke**: `deploy/dev`의 `aura-rpc-smoke-rr` 등은 **dev 하네스만** — 제품 경로에 포함하지 않는다.

### 4.3 공통

- 동일 논리 서비스(`svc-memory`)라도 **async Function**과 **sync Function**을 배포 단위로 분리한다. 메모리 **쓰기** 소유권은 여전히 `svc-memory` async 쪽만.
- Environment는 **nodejs/python × 계급 공용** (`aura-nodejs-async` / `aura-nodejs-sync` / `aura-python-async` / `aura-python-sync`). **`custom`은 공유 Environment가 아니라 container executor 이미지**다. **서비스별** Environment 금지.
- **비채택**: OpenFaaS. **예외(하드코드)**: memory capture/recall · control-resolve · compliance-erase = ns `aura` Deployment(+Service); memory batch = CronJob([`memory-control-hardcode.md`](deploy/docs/memory-control-hardcode.md) · [`memory-batch-cronjobs.md`](deploy/docs/memory-batch-cronjobs.md)). agent/mcp는 task/rpc 브리지+Fission 유지. NATS→Function HTTP는 공용 RPC/task 브리지만 (Aura 서비스 간 임의 HTTP API 금지 — §1 #1 예외는 Router 중계).

---

## 5. 4유형 메모리와 파이프라인

topic LTM 계층. ENUM 이름은 유지 · 의미 재정의. 정본 [`deploy/docs/memory-capture-topic-ltm.md`](deploy/docs/memory-capture-topic-ltm.md).

| `memory_type` | 질문 | 저장 요지 | 검색 |
|---------------|------|-----------|------|
| `short_term` | 이 세션에서 **지금 열린 주제**는? | 활성 topic **스냅샷**; **월 파티션 TTL DROP**; **embed/HNSW 금지** | `session_id` 최근순만 |
| `episodic` | 이 **주제 서사**는? | topic 누적 요약 · `metadata.topic_id` | vector + BM25 |
| `long_term` | **주제 무관** 오래 참인 사실·선호는? | 원자 사실 item · supersede/`valid_until` | hybrid |
| `semantic` | **엔티티·관계**는? | **정본** `memory_nodes`/`memory_edges`; item=파생 verbalization | 시드+방어적 1–2홉 + vector |

**유형 부여 (승격 사다리 퇴역)**

- capture LLM+`persist_capture_result`가 유형을 **한 번에** 기록한다 (같은 TX에 여러 타입 가능).
- CronJob/`promote_once` `short_term`→`episodic`→… 사다리 **금지** ([`memory-consolidate-promotion.md`](deploy/docs/memory-consolidate-promotion.md) deprecated).
- 유사도 점수만으로 `memory_type`을 바꾸지 않는다.
- `memory_topic_summaries`는 라우팅/커서 SoR이며 inject 직접 소스가 아니다.

**파이프라인**

1. Agent 턴 종료 → `aura.tasks.memory.capture` (`recent_turns`=user 입력+assistant 최종 텍스트(+`parts`) · `session_id` · turn cursor). 요약 입력은 `recent_turns`(질문+답변)다 — `text`(질문만) 아님
2. `memory_capture` **한 프로세스**: load topics → Gateway summarize → triple extract → **`persist_capture_result`**(topic+items+graph 단일 TX) → embed(`short_term` 스킵) → `aura.events.memory.capture.done`
3. 단독 `aura.tasks.memory.store` / `.embed` / `.consolidate` **퇴역**
4. **K8s CronJob** (UTC 일 1회) → `/aura-memory-{ttl,archive,object-gc}` only
5. 다음 턴 전 → `aura.rpc.memory.recall` → Agent 컨텍스트 주입 (graph=시드+1–2홉; 온디맨드 drill-down=후속)

> **구현 상태 (2026-12-22):** recall의 graph 분기는 아직 없다(graph는 쓰기만 동작). 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

---

## 6. PostgreSQL 스키마 (초안)

확장: `vector`(pgvector — 저장·`halfvec` 포함), `pg_trgm`(보조). BM25/전문 검색은 **stock `tsvector` + GIN + `ts_rank`/`ts_rank_cd`** 로 고정한다(ROADMAP 결정 로그 2026-11-18). ParadeDB/`pg_search`는 M1 비채택(품질 갭 실측 시 재평가). 아래 DDL의 `content_tsv` 경로가 정본이다.

**pgvector 인덱스 제약 (계약에 반영)**

- `vector`/`halfvec` **차원 미지정** 컬럼에 행을 넣는 것은 허용되나, 그 컬럼에 **직접** `USING hnsw` / `ivfflat` 를 걸면 `column does not have dimensions` 로 실패한다.
- `vector` HNSW 상한 **2000**차원. `halfvec` HNSW 상한 **4000**차원(메모리·디스크 약 1/2). Aura 인덱스 경로는 **`halfvec`만** 사용한다.
- 서로 다른 `(model, version)`·차원은 **한 HNSW 공간에서 비교하지 않는다**. recall은 활성 `model_key`만 질의한다.
- 멀티테넌트 공유 HNSW는 **pgvector ≥ 0.8** + `hnsw.iterative_scan` 없이 배포하지 않는다(§6.2.3).

### 6.1 쓰기 소유

| 테이블 | 쓰기 소유 |
|--------|-----------|
| `memory_items`, `memory_topic_summaries`, `memory_chat_sessions`, `memory_chat_messages`, `memory_embeddings`, `memory_nodes`, `memory_edges`, `memory_audit` | **`svc-memory`만** |
| `tenant_meta`, `source_meta`, `user_meta`, `user_meta_items`, `control_user_secrets`, `control_attachments`, `control_audit`, **ACL/membership** (DDL·resolve/admin: [`deploy/docs/svc-control-resolve.md`](deploy/docs/svc-control-resolve.md) · [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) · [`deploy/docs/chat-identity-acl.md`](deploy/docs/chat-identity-acl.md) · [`deploy/sql/control_meta.sql`](deploy/sql/control_meta.sql) · [`deploy/sql/control_acl.sql`](deploy/sql/control_acl.sql)) | **`svc-control`만** |
| `agent_checkpoints` (DDL·소유: [`deploy/docs/agent-checkpoints.md`](deploy/docs/agent-checkpoints.md) · [`deploy/sql/agent_checkpoints.sql`](deploy/sql/agent_checkpoints.sql)) | **`agent_invoke`만** (예외). 만료 행 삭제와 참여자 원장 쓰기는 svc-memory TTL만 |
| `agent_checkpoint_tenants` · `agent_checkpoint_participants` ([`deploy/sql/agent_checkpoint_retention.sql`](deploy/sql/agent_checkpoint_retention.sql)) | **svc-memory TTL**(원장 upsert·만료 삭제) · 파기 작업자(대상 원장 삭제). `aura_agent` 접근 없음 |

### 6.1.1 컨트롤 메타 DDL (`tenant_meta` / `source_meta` / `user_meta` / `user_meta_items` / `control_audit`)

정본 DDL: [`deploy/sql/control_meta.sql`](deploy/sql/control_meta.sql). resolve: [`deploy/docs/svc-control-resolve.md`](deploy/docs/svc-control-resolve.md). 관리 HTTP·Admin UI: [`deploy/docs/admin-ui.md`](deploy/docs/admin-ui.md) (MVP 스냅샷 [`admin-ui-mvp.md`](deploy/docs/admin-ui-mvp.md)).

**`source_meta` 불변 vs mutable:** `entrypoint`/`function`/`bundle_uri`/`checksum`/`sig_uri`/`config`/`runtime`/`kind`/`name`/`version` 은 INSERT 후 **UPDATE 금지**(새 version만). **UPDATE 허용:** (1) **`status`** — `pending→active`(activate)·`active→retired`(retire); INSERT 초기값=`pending`. (2) **`ephemeral`** — `BOOLEAN NOT NULL DEFAULT false` · 빌더 테스트=`true` · **publish**=`false`만(true 재전환 금지) · 갤러리 기본=`false` · `created_at+7d`이고 `ephemeral=true`면 control CronJob **retire**. resolve는 `status=active`이면 ephemeral이어도 성공. `config`에 `runtime`/`function` 키 금지. custom은 `function` NOT NULL·`entrypoint` NULL, nodejs/python은 그 반대.

**activate checksum:** 클라이언트 제출 checksum은 기대값. `POST …/activate` 시 `svc-control`이 RustFS 객체를 읽어 sha256을 **서버에서** 계산·대조한 뒤에만 `pending→active`.

**Tenant picker:** `tenant_meta` ∪ `DISTINCT source_meta.tenant_id` ∪ UI UUID 직접 입력. `display_name`은 `tenant_meta`만. env CSV tenant seed 비범위. **AuthN**=엣지([`chat-authn-edge.md`](deploy/docs/chat-authn-edge.md)) · **ACL**=[`chat-identity-acl.md`](deploy/docs/chat-identity-acl.md) · DDL [`control_acl.sql`](deploy/sql/control_acl.sql).

**Agent visibility / MCP grant (요약):** visibility=`private|group|tenant|global` (`public`=`tenant` alias) · `global`은 platform 카탈로그(`AURA_PLATFORM_TENANT_ID`)만 · MCP grant도 principal/group/`tenant`/`global` 대칭 · list/resolve는 caller TX∪platform TX 합성(RLS 구멍 없음) · cfg.tools ∩ grants. Chat=셀프서비스(`global` 제외) · Admin=CRUD. 복제/Promote 비범위 — [`chat-identity-acl.md`](deploy/docs/chat-identity-acl.md).

**Principal:** `crates/aura-principal` `verify_principal` — GW/`control-admin` 공유. IdP 클라이언트 코드 금지. **Local AuthN:** `aura-auth` · DDL [`deploy/sql/control_local_auth.sql`](deploy/sql/control_local_auth.sql) · k8s [`deploy/k8s/auth/`](deploy/k8s/auth/).

```sql
-- 요약. tenant_meta = ops catalog (FORCE RLS · policy ALL true; grants=control-admin).
-- source/user/audit = FORCE RLS + set_config('app.tenant_id', $1, true) — §2.1
CREATE TABLE tenant_meta (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- omit on create → auto
  display_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE source_meta (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  kind TEXT NOT NULL,          -- 'agent' | 'mcp'
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  entrypoint TEXT,             -- module.path:attr (nodejs/python); NULL when custom
  function TEXT,               -- Fission Router name; custom only (NULL otherwise)
  ephemeral BOOLEAN NOT NULL DEFAULT false,  -- mutable; publish→false; +7d GC retire
  bundle_uri TEXT NOT NULL,    -- s3://… or custom://fission-function/{function}
  checksum TEXT NOT NULL,
  sig_uri TEXT,
  config JSONB NOT NULL DEFAULT '{}',
  runtime TEXT NOT NULL DEFAULT 'nodejs',  -- 'nodejs' | 'python' | 'custom' (func-env; not in cfg)
  inputs JSONB,                -- 입력 항목 선언 [{name,type,secret,required,user_editable,…}] · 값 없음
  secret_refs JSONB,           -- { <input>: k8s:secret/<ns>/<name>#<key> } 관리자 시크릿 참조만 (설계 · 구현 전)
  status TEXT NOT NULL,        -- 'pending' | 'active' | 'retired'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, name, version)
);

CREATE TABLE user_meta (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  source_meta_id UUID NOT NULL REFERENCES source_meta(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,            -- 오버레이 구분 키 (사용자·그룹·업체·프리셋 식별자)
  visibility TEXT NOT NULL DEFAULT 'private', -- 'private' | 'group' | 'tenant'
  owner_principal TEXT,                  -- visibility='private' 소유·권한 주체
  group_id UUID REFERENCES control_groups(id) ON DELETE CASCADE, -- visibility='group' 대상
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_meta_id, principal_id)
);

-- 오버레이 하위 키·값 항목 (기존 user_meta.config / secrets_ref / control_input_bindings 대체)
CREATE TABLE user_meta_items (
  tenant_id UUID NOT NULL,
  overlay_id UUID NOT NULL REFERENCES user_meta(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value JSONB,                           -- 일반 값 (시크릿 참조와 배타)
  user_secret_id UUID REFERENCES control_user_secrets(id) ON DELETE RESTRICT,
  secret_ref TEXT,                       -- k8s:secret/aura-mcp-secrets/<name>#<key> 참조만; plaintext 금지
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (overlay_id, key),
  CHECK (((value IS NOT NULL)::int + (user_secret_id IS NOT NULL)::int + (secret_ref IS NOT NULL)::int) = 1)
);

-- append-only audit (UPDATE/DELETE 앱 경로 금지)
CREATE TABLE control_audit (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  reason TEXT,
  detail JSONB,                -- 식별자·해시·등급만 (원문·시크릿 금지) · HITL 감사(§9.8)
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

도구 실행 정책 `control_tool_policies`(`(tenant_id, server, version NULL=전 버전, tool '*'=서버 전체)` → `mode`·`risk`·`timeout_s`·`approver`) DDL·합성 규칙: [`deploy/docs/hitl-approval.md`](deploy/docs/hitl-approval.md) §3. `kind=mcp` resolve 응답은 합성된 `tool_policies`를 담는다(조회 실패=`status: unavailable`).

resolve 요청은 선택적 `overlay_id`(UUID)를 받을 수 있다. **`overlay_id` 미지정**이면 번들(`source_meta`) 공개 범위(`control_source_acl`)만 검사하고 번들의 기본 `config`·`secret_refs`만 반환한다(`user = null`). **`overlay_id` 지정**이면 번들 공개 범위 + 해당 `user_meta`(`id = overlay_id`, `source_meta_id = source.id`)의 공개 범위(`visibility`: `private`·`group`·`tenant`)를 모두 검사(`acl_denied`)한 뒤, `user_meta_items`를 번들 기본값 위에 1-depth 키 단위로 병합(overlay wins)해 `type=control.resolve.done` (`source` + `user` + `cfg` + `inputs` + `secret_refs` + top-level `runtime`)으로 반환한다(기존 `user_meta.config`·`secrets_ref`·`bindings` 대체 · 설계 확정, 구현 전환 대상). `aura.rpc.control.resolve` 브리지 Warm(minReplicas ≥ 2): [`deploy/docs/control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md) · `deploy/k8s/control-resolve/`. Pooler SELECT: [`services/control/src/pooler_select.rs`](services/control/src/pooler_select.rs) (Rust · RecordingClient) · live [`sqlx_pooler`](services/control/src/sqlx_pooler.rs)/[`pg_dsn`](services/control/src/pg_dsn.rs) · Node 참고 [`services/control/pooler-lookup.js`](services/control/pooler-lookup.js).

### 6.1.2 런타임 체크포인트 DDL (`agent_checkpoints`)

정본 DDL: [`deploy/sql/agent_checkpoints.sql`](deploy/sql/agent_checkpoints.sql). 소유·`content_ref`/시크릿 규칙: [`deploy/docs/agent-checkpoints.md`](deploy/docs/agent-checkpoints.md).

```sql
-- 요약 (FORCE RLS + set_config('app.tenant_id', $1, true) — §2.1)
-- Zero Direct Write 예외: agent_invoke만 INSERT (Pooler). memory_*/Gateway 쓰기 금지.
CREATE TABLE agent_checkpoints (
  id                   UUID PRIMARY KEY,
  tenant_id            UUID NOT NULL,
  run_id               TEXT NOT NULL,     -- Gateway UUIDv7
  session_id           TEXT NOT NULL,
  principal_id         TEXT NOT NULL,
  seq                  BIGINT NOT NULL,   -- UNIQUE (tenant_id, run_id, seq)
  parent_id            UUID,
  kind                 TEXT NOT NULL,     -- 'turn' | 'tool' | 'final' | 'interrupt'(HITL · 인자 해시만)
  state_schema_version INTEGER NOT NULL DEFAULT 1,
  state                JSONB NOT NULL DEFAULT '{}',  -- 작은 재개 스냅샷; 시크릿 plaintext 금지
  content_ref          TEXT,              -- 대용량/PII → Object Store (§8)
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

append-only. resume는 동일 `(tenant_id, run_id)`의 최대 `seq`. **보존:** `created_at`부터 **14일**(전 테넌트 공통). 기존 `aura-memory-ttl-cron`이 만료 행을 지우고, 같은 사용자가 그 대화의 `memory_chat_*`에 없을 때만 `(tenant_id, session_id, principal_id, first_seen_at, last_seen_at)` 원장을 남긴다. 원장은 최종 참여 뒤 **97일**이며 다른 행이 남아 있어도 연장하지 않는다. A2A 연속성은 14일 안의 행만 쓴다. 참조 파일은 행이 지워진 뒤 기존 object GC(90일 유예)를 따른다. 대기 원장이 생기면 대기 중 체크포인트는 `expires_at`까지 남기고 만료 정리가 건너뛴다 — 지금은 문서만, 대기 상한은 그 기능에서 정한다. 지금의 1단계 `interrupt` 행은 14일에 지운다. 상세 [`deploy/docs/agent-checkpoints.md`](deploy/docs/agent-checkpoints.md).

> **구현 상태 (2026-12-23):** Node·Python writer와 agent-invoke Secret `aura-agent-pg`(전용 계정 `aura_agent` · [`agent-checkpoints.md`](deploy/docs/agent-checkpoints.md#db-계정)) · sandbox Pooler egress. A2A 연속성 읽기는 `session_id`+`principal_id`. Node·Python 모두 성공한 턴마다 `final` 행 · `task.resume`이면 같은 run의 마지막 `seq`를 잇는다(턴 상태 복원은 HITL 2단계). 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

### 6.2 메모리 DDL

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TYPE memory_type AS ENUM (
  'short_term',
  'long_term',
  'episodic',
  'semantic'
);

-- memory_items: LIST(memory_type). short_term/episodic는 하위 RANGE(created_at 월)로 TTL DROP.
CREATE TABLE memory_items (
  id              UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  principal_id    TEXT,
  agent_id        TEXT,
  session_id      TEXT,
  run_id          TEXT,
  memory_type     memory_type NOT NULL,
  content         TEXT NOT NULL,
  content_tsv     tsvector GENERATED ALWAYS AS (
                    to_tsvector('simple', coalesce(content, ''))
                  ) STORED,
  metadata        JSONB NOT NULL DEFAULT '{}',
  confidence      REAL,
  source_event_id UUID,
  supersedes_id   UUID,  -- 논리 참조(FK 없음). PK가 (id, memory_type, created_at)이라 UNIQUE(id) 불가
  valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, memory_type, created_at)
) PARTITION BY LIST (memory_type);
-- upsert: ON CONFLICT (id, memory_type, created_at). ON CONFLICT (id) 불가(파티션 UNIQUE는 파티션 키 포함 필수).
-- memory_items(id)만 가리키는 FK 금지 — 참조 테이블이 파티션 키를 갖지 않으면 생성 자체가 실패하고,
-- episodic 월 파티션 DROP도 inbound FK에 막힌다. item_id·supersedes_id는 앱 논리 참조.

-- CREATE TABLE memory_items_short_term PARTITION OF memory_items
--   FOR VALUES IN ('short_term') PARTITION BY RANGE (created_at);
-- CREATE TABLE memory_items_episodic PARTITION OF memory_items
--   FOR VALUES IN ('episodic') PARTITION BY RANGE (created_at);
-- CREATE TABLE memory_items_long_term PARTITION OF memory_items
--   FOR VALUES IN ('long_term');
-- CREATE TABLE memory_items_semantic PARTITION OF memory_items
--   FOR VALUES IN ('semantic');
-- 월 파티션 예: ... FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');

CREATE INDEX idx_memory_items_scope
  ON memory_items (tenant_id, memory_type, session_id, created_at DESC);
CREATE INDEX idx_memory_items_facts ON memory_items_semantic (tenant_id, principal_id);  -- 같은 사실 찾기
CREATE INDEX idx_memory_items_tsv ON memory_items USING GIN (content_tsv);
CREATE INDEX idx_memory_items_metadata ON memory_items USING GIN (metadata);

-- 임베딩: 방안 B — LIST(model_key) + 파티션별 halfvec(N) HNSW.
-- short_term 행은 embed 금지(세션 최근순 recall만). episodic/long_term/semantic만 적재.
CREATE TABLE memory_embeddings (
  id           UUID NOT NULL DEFAULT gen_random_uuid(),
  item_id      UUID NOT NULL,
  tenant_id    UUID NOT NULL,
  memory_type  memory_type NOT NULL
                 CHECK (memory_type IN ('episodic', 'long_term', 'semantic')),
  model        TEXT NOT NULL,
  version      TEXT NOT NULL,
  model_key    TEXT NOT NULL,
  dims         INT NOT NULL CHECK (dims > 0 AND dims <= 4000),
  embedding    halfvec NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, model_key),
  UNIQUE (item_id, model_key),
  CHECK (model_key = model || ':' || version)
) PARTITION BY LIST (model_key);

-- 활성 모델 파티션 + HNSW: ARCHITECTURE §6.2.1. 구형 모델 DETACH/DROP.
-- item 삭제·에피소딕 월 파티션 DROP 시 대응 embed 행도 배치로 정리(§6.2.2).

CREATE TABLE memory_nodes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  entity_type  TEXT NOT NULL,
  name         TEXT NOT NULL,
  props        JSONB NOT NULL DEFAULT '{}',
  item_id      UUID,  -- 논리 참조 → memory_items.id (FK 없음; supersedes_id와 동일 이유)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, entity_type, name)
);

CREATE TABLE memory_edges (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  source_node_id  UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  target_node_id  UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  relation_type   TEXT NOT NULL,
  props           JSONB NOT NULL DEFAULT '{}',
  valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_node_id <> target_node_id)
);

-- 유효 엣지만(핫 경로). valid_until IS NULL = 현재 유효(또는 만료 없음).
CREATE INDEX idx_memory_edges_out
  ON memory_edges (tenant_id, source_node_id, relation_type)
  WHERE valid_until IS NULL;
CREATE INDEX idx_memory_edges_in
  ON memory_edges (tenant_id, target_node_id, relation_type)
  WHERE valid_until IS NULL;
-- 만료·이력 조회가 필요하면 별도 비스캔 인덱스(선택, M1 DESIGN).

CREATE TABLE memory_audit (
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL,
  item_id    UUID,
  action     TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
-- 월 파티션 생성·N개월 후 DROP. Soft delete 없음 — 파티션 단위 수명.
```

RLS: `tenant_id::text = current_setting('app.tenant_id', true)` (또는 동등)와 일치하는 행만. GUC는 **§1.4 / §2.1** 대로 트랜잭션마다 `set_config(..., true)`. 정책 SQL·롤 이름은 M1 `svc-memory` DESIGN에 둔다.

### 6.3 Hybrid recall

`aura.rpc.memory.recall` 요청(초안):

```json
{
  "tenant_id": "...",
  "principal_id": "...",
  "session_id": "...",
  "query": "...",
  "types": ["long_term", "semantic", "episodic", "short_term"],
  "top_k": 12
}
```

> **구현 상태 (2026-12-22):** 2·3·4단계(`short_term`·vector·BM25)가 구현됐다. 5 graph는 목표 계약이다. 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

응답: RRF(또는 가중 합)로 병합한 item 목록. 단계:

1. scalar 필터: `tenant_id`, `valid_until IS NULL OR valid_until > now()`, 선택 `session_id`/`principal_id`; **유형별 파티션 프루닝**
2. `short_term`: HNSW 없이 세션 최근순만
3. vector: **활성 `model_key`만** + `memory_type IN ('episodic','long_term','semantic')` + **`tenant_id`를 같은 SQL WHERE에** — `(embedding::halfvec(N)) <=> …`. 혼비교 금지. 트랜잭션 시작 시 필수:
   ```sql
   SET LOCAL hnsw.iterative_scan = relaxed_order;  -- pgvector >= 0.8
   SET LOCAL hnsw.ef_search = 40;                  -- M1 고정 · deploy/docs/memory-embed-guard-iterative-scan.md
   SET LOCAL hnsw.max_scan_tuples = 20000;
   ```
   **앱 단 post-filter 금지.** 상세·폴백은 §6.2.3.
4. BM25: `content_tsv` (핫 파티션)
5. graph: `semantic` **방어적 1–2홉**(§6.2.4) — 벡터/BM25 시드 노드에서만 확장
6. 유형 예산: short_term 슬롯 / episodic / long_term+semantic 분리 — **Agent 주입 수치 고정** (아래 · [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md))

Agent는 **이 recall 응답 `items[]`만** 메모리 컨텍스트에 넣는다. 원문 전량·PG 직접 SELECT·`content_ref` 우회 덤프 금지(§1 #9).

**주입 vs 온디맨드:** 현재 `agent_invoke`는 턴 시작 **1회 recall → 슬롯 패킹(요약)** 만 한다. 이는 Agent **tool이 아니다**. 유형별 재질의·`item_id` 상세·허용된 detail 조회 같은 **온디맨드 경로는 미구현**(후보: 플랫폼 내장/서명 tool → `aura.rpc.memory.recall` 재호출 또는 `memory.get`; **MCP/테넌트 번들의 PG SELECT 금지** · `mcp_invoke` PG 금지 유지). ROADMAP 미결정.

**Agent 주입 슬롯·토큰 예산 (M2 고정 · 패킹 구현=M3)**

| 슬롯 | 아이템 (default) | 토큰 상한 |
|------|------------------|-----------|
| short_term | **4** (`min(4, top_k)`) | **512** |
| episodic | hybrid 잔여 중 타입 분리 | **768** |
| long_term+semantic | hybrid 잔여 중 타입 분리 | **768** |
| **합계** | `top_k` default **12** | **2048** |

추정: `ceil(utf8_bytes/4)`. 슬롯 미사용분 재할당·spill 금지. 상세·절삭 규칙·Non-goals는 [`deploy/docs/agent-inject-contract.md`](deploy/docs/agent-inject-contract.md).

### 6.2.1 임베딩 파티션 운영 규칙

| 규칙 | 내용 |
|------|------|
| 저장 타입 | 부모 `embedding halfvec` (typemod 없음). 인덱스 경로만 `halfvec(N)` 캐스트 |
| 파티션 키 | `model_key = model \|\| ':' \|\| version` |
| 파티션당 인덱스 | 해당 `dims = N` CHECK + `hnsw ((embedding::halfvec(N)) halfvec_cosine_ops)` |
| **활성 핀 (M1)** | `AURA_EMBEDDING_MODEL=BAAI/bge-m3` · `version=1` · `dims=1024` · `model_key=BAAI/bge-m3:1` — [`deploy/docs/memory-embedding-active.md`](deploy/docs/memory-embedding-active.md) |
| 새 모델 | `ATTACH`/`CREATE PARTITION` + HNSW 생성 후 embed 워커의 active `model_key` 전환 |
| 폐기 | `DETACH PARTITION` → `DROP TABLE` (테이블 rewrite 없이 제거) |
| 금지 | 부모 테이블에 차원 없는 `hnsw(embedding)`; `vector` 타입 HNSW(2000 상한·용량); 다모델 단일 인덱스; **`short_term` embed** |
| 멀티테넌트 질의 | 공유 인덱스 + **`hnsw.iterative_scan`** (§6.2.3). 미검증 상태로 1만 유저 공유 금지 |

### 6.2.2 수명주기 · TTL · 아카이브

| 대상 | 파티션 | 핫 유지 | 제거/아카이브 |
|------|--------|---------|----------------|
| `short_term` items | LIST + **월 RANGE** | **14일** | **파티션 DROP** (DELETE+VACUUM 비선호). 내구 HNSW **미사용** |
| `episodic` items (+embeds) | LIST + **월 RANGE** | **24개월**(핫) | 콜드: `aura.tasks.memory.archive` → Object Storage **Parquet** 적재·검증 → **DROP**. recall은 행 나이 24개월에서 제외. Soft `valid_until`만으로 방치 금지 |
| `long_term` / `semantic` | LIST (시간 RANGE는 연 단위 선택) | 장기 | `valid_until` + `supersedes_id`(capture); 대량 폐기는 배치 |
| `memory_audit` | **월 RANGE** | **12개월** | 오래된 월 파티션 **DROP** |
| `memory_embeddings` | LIST(`model_key`) | 활성 모델 | 모델 폐기 DETACH/DROP; 에피소딕 월을 아카이브할 때 그 행의 임베딩도 같은 트랜잭션에서 삭제 |

**태스크**

- `aura.tasks.memory.ttl` — 만료 short_term/episodic/audit **월 파티션** DROP 스케줄 (MQT, scale-to-zero OK)
- `aura.tasks.memory.archive` — 콜드 episodic export(Parquet) → object store → 검증 → DROP; 완료 이벤트 `aura.events.memory.archived` — [`deploy/docs/memory-archive.md`](deploy/docs/memory-archive.md)
- `aura.tasks.memory.object_gc` — 유예(90일) 경과 미참조 `content_ref` 객체 삭제 배치 — [`deploy/docs/object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md)

**수치 (M1 고정 · TTL DROP·archive 구현)** — 본문 [`deploy/docs/memory-ttl-policy.md`](deploy/docs/memory-ttl-policy.md) · DROP job [`deploy/docs/memory-ttl-drop.md`](deploy/docs/memory-ttl-drop.md)

- short_term 핫: **14일** — DROP iff 파티션 상한 `U <= now() - interval '14 days'`
- episodic 핫: **24개월**; 이후 archive 대상
- audit 핫: **12개월**

`valid_until`은 논리 만료·승격용이다. **인덱스/디스크 회수는 파티션 DROP·아카이브가 정본**이다.

### 6.2.3 멀티테넌트 HNSW (post-filter 함정)

**문제.** 수백~수천 테넌트가 하나의 `model_key` HNSW를 공유할 때, ANN이 전역 이웃 K개만 모은 뒤 `tenant_id = $1`로 걸러내면, 행 수가 적은 테넌트는 K 안에 한 건도 없어 **Recall = 0**이 된다.

**기본 완화 (필수)** — 수치 본문 [`deploy/docs/memory-embed-guard-iterative-scan.md`](deploy/docs/memory-embed-guard-iterative-scan.md)

| 항목 | 계약 |
|------|------|
| pgvector | **≥ 0.8** (iterative_scan 지원) |
| 세션/트랜잭션 | 매 recall: `SET LOCAL hnsw.iterative_scan = relaxed_order`; `ef_search = **40**`; `max_scan_tuples = **20000**` |
| SQL | `WHERE tenant_id = $1 AND … ORDER BY embedding <=> $q LIMIT $k` — 필터와 ANN을 **한 쿼리**로 |
| 금지 | 전역 Top-K 결과 집합을 앱에서 테넌트 필터링 |
| short_term | `memory_embeddings` DDL CHECK + embed 앱 사전 거부로 **비적재**; recall은 최근순만 (§6.2.1·위 문서) |

**M1 검증 픽스처 (합격 조건)** — 본문 [`deploy/docs/memory-hnsw-multitenant-fixture.md`](deploy/docs/memory-hnsw-multitenant-fixture.md) · `smoke-memory-hnsw-multitenant.sh`

1. 대형 테넌트 A에 대량 embed, 소형 테넌트 B에 소수 embed(의도적으로 유사 벡터가 A에 더 많게).
2. B로 recall 시 **≥1건** 반환 (이상적으로 요청 top_k까지 B 행).
3. `iterative_scan` off 대조 시 B가 0건이 되는 경우를 회귀 테스트로 남긴다(함정 재현).

**승격 경로 (M1 검증 실패 또는 운영 KPI 미달 시 — 택일·병행)**

| 옵션 | 내용 |
|------|------|
| **T1** | `memory_embeddings`에 `tenant_bucket = hash(tenant_id) % N` 추가, **LIST/HASH 서브파티션** + 버킷별 HNSW (질의 시 버킷 프루닝) |
| **T2** | 초대형(“whale”) 테넌트는 **전용 파티션/인덱스** (`model_key` 또는 `tenant_id` 전용 자식 테이블) |
| **T3** | 테넌트 행 수 임계 미만이면 HNSW 대신 **exact/BRIN+필터** 또는 BM25 비중 상향 (DESIGN에 임계 기입) |

기본 배포는 **공유 `model_key` + iterative_scan**. T1/T2는 검증·SLO 실패 시에만 스키마를 확장한다(결정 로그에 기록).

### 6.2.4 그래프 순회 방어 (`memory_edges`)

**인덱스 (M1에 포함)**

| 인덱스 | 용도 |
|--------|------|
| `idx_memory_edges_out` `(tenant_id, source_node_id, relation_type) WHERE valid_until IS NULL` | 순방향 1홉 |
| `idx_memory_edges_in` `(tenant_id, target_node_id, relation_type) WHERE valid_until IS NULL` | **역방향** 1홉 |
| (선택) 만료 포함 btree | 감사·이력; recall 핫 경로 사용 금지 |

**유효 엣지 predicate (모든 순회 SQL)**

```sql
valid_from <= now()
AND (valid_until IS NULL OR valid_until > now())
```

핫 인덱스는 `valid_until IS NULL` partial과 맞춘다. 만료 임박 행은 배치가 `valid_until`을 설정해 핫 집합에서 제외한다.

**쓰기 (M4)** — `memory_nodes`/`memory_edges` INSERT·`valid_until`·엔티티 추출은 svc-memory `graph` 모듈만 (§1 #5). 정본 [`deploy/docs/memory-graph-write.md`](deploy/docs/memory-graph-write.md). walk 한도와 충돌 없음.

**순회 한도 (M1 고정 · walk 구현 잔여 — ROADMAP M4 `[ ]`)** — 본문 [`deploy/docs/memory-graph-traversal.md`](deploy/docs/memory-graph-traversal.md)

| 가드 | 값 | 의미 |
|------|----|------|
| `max_depth` | **2** | 재귀/반복 상한. 3+ 금지 |
| `per_hop_limit` | **50** | 노드당 확장 엣지 상한(방향·relation 합산) |
| `max_nodes_total` | **100** | 한 recall 그래프 확장 노드 상한 |
| `max_edges_total` | **200** | 한 recall에서 읽는 엣지 상한 |
| `supernode_degree_cap` | **64** | 허브 노드 fan-out 캡 |
| `cycle` | visited set | 방문한 `node_id` 재확장 금지 |

**알고리즘 골격**

1. 시드: vector/BM25/아이템 → `memory_nodes` (소수).
2. depth 1..`max_depth`: frontier마다 out+in을 유효 predicate로 조회, 노드당 `per_hop_limit`, 슈퍼노드는 `supernode_degree_cap`.
3. `visited`에 없으면 추가; `max_nodes_total` / `max_edges_total`이면 중단.
4. 결과를 recall RRF 후보에 합류(가중치는 DESIGN).

**금지:** `WITH RECURSIVE` 무제한; `target_node_id` 풀스캔; 테넌트 가드 없는 조인; depth>2.

---

## 7. 런타임 invoke / 번들 형태

참고(계승 아님): agent-runtime의 pool·factory 아이디어.

**태스크 / HTTP invoke** — Aura 202+SSE가 SoR. Gateway는 AG-UI `RunAgentInput` 호환 필드를 normalize한다(`threadId`→`session_id`, `messages`/`tools`/`context`/`state`/`forwardedProps` 보존, `runId`는 **Gateway 발급·덮어씀**).

```json
{
  "run_id": "<uuidv7>",
  "agent": "name",
  "version": "1.2.3",
  "input": {},
  "session_id": "...",
  "stream": true,
  "after_seq": 0,
  "messages": [],
  "tools": [],
  "context": [],
  "state": {},
  "forwardedProps": {},
  "principal": { "id": "...", "tenant_id": "..." }
}
```

`stream: true`(대화형 기본)면 `agent_invoke`가 `aura.stream.<run_id>`에 **AG-UI+`seq`** 를 낸다. 클라이언트는 202 직후 같은 `run_id`로 Gateway SSE/WS를 연다(`?after_seq=` 지원). 업링크는 `aura.control.<run_id>`. 단일 POST→즉시 SSE façade는 non-SoR 선택(문서만).

**MCP (`aura.tasks.mcp.invoke` / `aura.rpc.mcp.tool`)**:

```json
{
  "server": "name",
  "version": "1.2.3",
  "overlay_id": "optional-uuid",
  "tool": "tool_name",
  "arguments": {},
  "principal": { "id": "...", "tenant_id": "..." }
}
```

Function은 `aura.rpc.control.resolve` 브리지로 `source_meta`(+`overlay_id` 지정 시 `user_meta`/`user_meta_items`)를 받고 `factory(cfg, secrets)`를 호출한다. 메타 쓰기는 `svc-control`만. 시크릿 취급은 §9.2. wire·DDL: [`deploy/docs/svc-control-resolve.md`](deploy/docs/svc-control-resolve.md). 브리지 Warm: [`deploy/docs/control-resolve-bridge.md`](deploy/docs/control-resolve-bridge.md). agent invoke 태스크·스트림 프레임: [`deploy/docs/agent-invoke-mqt.md`](deploy/docs/agent-invoke-mqt.md) · 외부 A2A 에이전트: [`deploy/docs/agent-a2a.md`](deploy/docs/agent-a2a.md). MCP MQT·RPC: [`deploy/docs/mcp-invoke-dual.md`](deploy/docs/mcp-invoke-dual.md) · 외부 Streamable HTTP: [`deploy/docs/mcp-streamable-http.md`](deploy/docs/mcp-streamable-http.md) · [`services/mcp-invoke/`](services/mcp-invoke/).

**테넌트 번들 바이트:** checksum은 **객체 전체**(zip이면 zip 파일). 로드 시 PK zip이면 해제 후 `entrypoint` 모듈을 엔트리로 하고, 아니면 단일 소스 파일로 `attr`만 사용(하위호환). zip slip(`..`) 거부. 플랫폼 Function archive(`build-*-archive.sh`)와 별개.

**실행 격리:** 테넌트 번들은 §9.1의 권한·네트워크 제한이 걸린 Function 파드에서만 로드한다. 플랫폼 서명 번들도 Egress NetworkPolicy는 동일하게 적용한다. 정책: [`deploy/docs/mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md).

---

## 8. 이벤트 JSON 공통 envelope

```json
{
  "id": "<uuidv7>",
  "type": "memory.candidates",
  "tenant_id": "...",
  "occurred_at": "2026-11-17T00:00:00Z",
  "payload": {},
  "content_ref": null
}
```

`id`는 멱등 키. NATS 페이로드 **256KB(262144) 초과** 또는 PII 본문은 **`content_ref`만** 넣고 `payload`에 원문을 두지 않는다(§9.3).

**Object Store 제품 (M2 / V2.1 · M4 경로 봉인):** **RustFS** (S3-compatible / SigV4 · Apache-2.0). 앱 버킷 **`aura-content` 단일** — prefix `tenants/{tenant_id}/refs/…` · `archive/…` · `bundles/…` 공유(용도별 버킷 분리 금지). PG Barman은 **`aura-pg` 별도 버킷·자격증명**. `content_ref` JSON·권한 정본: [`deploy/docs/object-store-content-ref.md`](deploy/docs/object-store-content-ref.md). 라이브 provision은 그 문서 Non-goals. `agent_invoke`와 `mcp_invoke`의 번들 읽기는 `GetObject`만이고, 캐시는 그 Pod의 메모리다. 리더: [`services/object-store/DESIGN.md`](services/object-store/DESIGN.md). 단일 노드 `aura-content` 매니페스트: [`deploy/k8s/rustfs/`](deploy/k8s/rustfs/). CI는 라이브 RustFS를 요구하지 않는다. Garage(AGPL)는 제거 — [`deploy/docs/object-store-rustfs-migration.md`](deploy/docs/object-store-rustfs-migration.md).

**고아 객체 GC (M2 / V2.2 · 구현=M4):** `aura.tasks.memory.object_gc` — `refs/` prefix만, 객체 age **≥ 90일**(`AURA_EVENTS` retention 정합)이고 PG live 참조가 없을 때만 `DeleteObject`. 참조 존재 시 **스킵**. **업로더 기록(`control_attachments`)은 참조가 아니다.** `refs/` 키를 저장하는 테이블은 모두 `memory_guard_content_ref` 트리거를 달고 GC의 참조 쿼리에 포함한다 — 삭제는 `memory_object_deletions`에 먼저 등록하고, 등록된 키의 새 참조는 DB가 거부한다. 정책: [`deploy/docs/content-object-lifecycle.md`](deploy/docs/content-object-lifecycle.md). 알고리즘·멱등 키·배치: [`deploy/docs/object-store-orphan-gc.md`](deploy/docs/object-store-orphan-gc.md).

---

## 9. 보안 · 비용 · 컴플라이언스 (엔터프라이즈)

### 9.1 멀티테넌트 코드 격리

| 규칙 | 내용 |
|------|------|
| 신뢰 경계 | 테넌트가 올린 커스텀 agent/mcp 번들은 **비신뢰 코드** |
| 런타임 | Function 컨테이너는 비root · capability 없음 · seccomp `RuntimeDefault`. 번들을 **내부 직원만** 올리는 동안의 기준이며, 외부 고객이 올리기 전에 gVisor(`runsc`)와 테넌트별 분리를 먼저 적용한다 |
| 네트워크 | Function 네임스페이스(`default`) **전체 Egress deny-default**; allowlist = NATS·**LLM Gateway**·`control-resolve`·object store(`aura-content`)·Fission `storagesvc`·K8s API·클러스터 DNS·클러스터 안의 MCP·**Pooler**(체크포인트)·**등록된 외부 주소**(`aura-egress-proxy` 경유). PG primary·관리 API는 닫는다. Function은 Nopsy를 직접 열지 않는다. `aura + nopsy`에서 LLM Gateway egress만 Nopsy Service를 허용한다(§9.4) |
| 격리 강화 | 고위험(`risk_tier=high`)은 **RuntimeClass=`kata` + 전용 노드풀** (`aura.sandbox/pool=kata` label · `NoSchedule` taint · RuntimeClass `scheduling`). Kata 풀 점유는 고위험만 (노드풀 미구축) |
| 플랫폼 번들 | 서명·checksum 검증 필수. **서명 번들도 권한·Egress는 동일** |

정책 정본(이름·allowlist·차등): [`deploy/docs/mcp-bundle-isolation.md`](deploy/docs/mcp-bundle-isolation.md).  
고위험 전용 RuntimeClass/노드풀(M5): [`deploy/docs/high-risk-tenant-nodepool.md`](deploy/docs/high-risk-tenant-nodepool.md) · `check-high-risk-tenant-nodepool.sh`.  
Egress 차단 검증(오프라인 계산 · 랩 실접속): [`deploy/docs/egress-block-verify.md`](deploy/docs/egress-block-verify.md) · `deploy/k8s/sandbox-egress/`.

> **구현 상태 (2026-12-23):** 권한 축소와 Egress 정책은 랩 `default`에 적용했다. 외부 주소 등록과 `aura-egress-proxy`는 구현했고([`egress-registration.md`](deploy/docs/egress-registration.md)) 랩에서 `enforce`(등록하지 않은 주소 거부)로 돈다. 프록시를 거치지 않는 외부 접속은 NetworkPolicy가 막는다. 번들 정적 분석은 랩에 적용했고 경고만 한다([`bundle-static-scan.md`](deploy/docs/bundle-static-scan.md)). 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

### 9.2 시크릿 전송 · 캐시

| 규칙 | 내용 |
|------|------|
| 전송 | NATS 클러스터·클라이언트 **mTLS** 필수(출시 전). resolve 응답의 시크릿은 암호화 채널만 |
| 로그/트레이스 | API 키·토큰·`secrets` 필드 **마스킹**; OTel attribute 허용 목록(Node·Rust·Python 공용 fixture 패리티); 스팬에 `aura.tenant_id`/`aura.session_id`/`aura.run_id` 필수; 원문 키는 테넌트 opt-in만(§9.9) |
| 프로세스 캐시 | Function 메모리 캐시 **TTL 짧음**(초안 ≤ 60s) + **키 로테이션/revoke 이벤트** 시 무효화(`aura.events.control.secrets.rotated`) |
| 금지 | 시크릿을 `AURA_EVENTS`·DLQ·스트림 프레임·OTel attribute에 기록 |

M3 와이어(오버레이·mask/cache/tls 가드·체크): [`deploy/docs/nats-mtls-secrets.md`](deploy/docs/nats-mtls-secrets.md) · `deploy/k8s/nats-mtls/` · `check-nats-mtls-secrets.sh`. 시크릿 스토어 본구현은 후속.

> **구현 상태 (2026-12-22):** 서비스 연결 코드와 배포 설정은 mTLS를 지원하지만 랩에 인증서를 적용하지 않아 아직 **평문 NATS**다. 마스킹은 `crates/aura-otel`. 번들 입력 시크릿 캐시는 TTL ≤ 60s이며, `aura-control-admin`이 `aura.events.control.secrets.rotated`를 발행하고 mcp-invoke가 구독해 즉시 무효화한다. 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

M4 OTel (Function·NATS·PG) attribute allowlist + 상관 ID + `maskSecrets` 재사용: [`deploy/docs/otel-function-nats-pg.md`](deploy/docs/otel-function-nats-pg.md) · [`services/otel/`](services/otel/) · `check-otel-function-nats-pg.sh`. live Collector/OTLP CI 필수는 Non-goal. **구현 상태 (2026-12-22):** 스팬 빌더만 있고 서비스에서 호출하지 않는다.

### 9.3 GDPR · 잊힐 권리

| 규칙 | 내용 |
|------|------|
| 핫 경로 | 이벤트 payload 최소화. 대용량·PII 본문은 `content_ref`(§8) |
| 저장 암호화 | **인프라 계층**이 맡는다 — PostgreSQL·RustFS·NATS JetStream 볼륨, etcd, 백업 파일을 모두 암호화한다. 앱은 본문을 따로 암호화하지 않고, 사용자·테넌트별 키와 KMS(OpenBao 등)를 두지 않는다. 테넌트 간 격리는 RLS와 권한 분리로 지킨다 |
| 삭제 | 개인정보 파기(`compliance.erase`)와 계정·자산 정리(사용자 탈퇴 · 테넌트 해지)는 **별도 기능**이다. 탈퇴·해지가 파기를 호출한다([`offboarding.md`](deploy/docs/offboarding.md)). 파기는 각 저장소의 **원본을 직접 삭제**한다(PG 행 · object · NATS 메시지 · 개인 시크릿). 키 파기(crypto-shredding)는 쓰지 않는다 |
| 백업 | 보관 기간을 고정하고 지나면 지운다. 파기 기록은 **백업과 분리된 곳**에 남기고, 복구한 뒤 사용자에게 열기 **전에** 백업 시점 이후의 파기를 다시 실행한다 |
| 완료 판정 | **작업 성공**과 **잔여 검증**은 별도 값이다. 하나라도 남으면 완료(`.done`)로 표시하지 않는다 — `.partial` + 정책상 보존 / 미삭제 / 확인 불가를 구분한 개수. 백업·로그·외부 제공자·번들 내부는 검사하지 않으며 결과에 항상 명시 |
| 범위 밖 사본 | 파기는 검사하지 않는 네 범위의 사본을 지우거나 검사하지 않는다. 백업은 위 «백업» 규칙을 따르고, 컨테이너 로그는 클러스터의 회전, OTel 트레이스는 보존 기간 만료에 맡긴다. Phoenix 데이터셋·실험·평가 결과는 파기 대상이 아니다. LLM 제공자·외부 MCP에는 운영자가 수동으로 삭제를 요청하고, 번들 안의 개인정보는 소유자 책임으로 고지만 한다. 결과와 완료 이벤트에는 이 범위 목록(`not_checked`)과 함께 범위마다 보존 기간이나 처리 방식(`not_checked_policy`)을 적는다. 이 값은 모든 요청에 같은 고정 정책이며 잔여 검증에 넣지 않는다. 세부 방침은 [`compliance-erase.md`](deploy/docs/compliance-erase.md) «확인하지 않는 범위» |
| 권한 | 승인된 `compliance_requests` 행만 파기를 시작한다. NATS 메시지는 근거가 아니다. 승인 뒤 **24시간 유예**(취소 가능) 전에는 아무것도 지우지 않으며, 승인 이후 요청된 데이터는 지우지 않는다. 테넌트 파기와 사용자 파기는 동시에 진행하지 않는다 |
| `AURA_EVENTS` 90일 | 보관 중에도 PII 원문 최소화. 파기 대상 메시지는 덮어써 삭제하고, 소유자를 알 수 없는 메시지는 만료까지 남는다 |
| `memory_audit` | 무기한 원문 금지 — 요약/해시·ref만 또는 TTL 파티션(§6.2.2)과 정합 |
| 작업 | `aura.tasks.compliance.erase` (**별도** Deployment · memory 파드 비포함 · `erase≠object_gc`) · [`deploy/docs/compliance-erase.md`](deploy/docs/compliance-erase.md) · [`services/compliance/`](services/compliance/). 이 작업자는 `memory_*`·`agent_checkpoints`·`agent_checkpoint_participants`·`control_*`의 개인정보 행을 **삭제할 수 있는 예외**다(쓰기 소유권 규칙의 예외 · 삭제와 대화 목록의 옛 제목 정리만). svc-memory 일일 TTL도 만료된 `agent_checkpoints`와 만료된 참여자 원장을 지우는 예외다. ns `aura-mcp-secrets`에는 `delete` 권한만 갖는다 |

> **구현 상태 (2026-12-29):** `compliance.erase`는 원본을 직접 지운다. 볼륨 암호화 적용은 아직 없다. 복구 뒤 재파기는 구현됐고, 랩에는 파기 기록 전용 버킷(Cloudflare R2 · 90일 bucket lock)이 준비됐다. 사용자 탈퇴·테넌트 해지는 설계만 있다. `memory_audit` 기록은 svc-memory 쓰기와 같은 트랜잭션이다([`services/memory/DESIGN.md`](services/memory/DESIGN.md) «memory_audit 기록»). 잔여 = [ROADMAP 「실구현·배선 잔여」](ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조).

### 9.4 중앙 LLM Gateway

| 규칙 | 내용 |
|------|------|
| 범위 | **모델 서빙(가중치 호스팅)은 여전히 범위 밖**. Aura Function은 공급자 API를 **직접 호출하지 않고** 클러스터 내 **LLM Gateway**만 호출 |
| 기능 | 테넌트/플랜 **Rate limit**, **Fallback 모델**(가용성), **Circuit Breaker**, **토큰·비용 로깅**(과금·이상 탐지), **콘텐츠 라우팅**(`model: aura-auto` → 휴리스틱 `simple\|medium\|complex` 티어; 가용성 Fallback과 축 분리), **response exact-match cache**(요청 해시 · hit 시 공급자/billing 스킵 · `aura.cache`; semantic 비채택; lab=process-local TTL 300s · multi-replica L2=Aura Valkey), **테넌트 하드 $ budget**(`max_budget`+`budget_duration` · 초과 시 공급자 미호출 · **402** `budget_exceeded` · usage/`cost_usd` 동일 SoR · Admin UI 후속) |
| 적용 | `agent_invoke`, `memory_capture`, consolidate 등 모든 LLM 호출 |
| 배포 | `services/llm-gateway` (또는 동등 관리형). Egress Policy의 유일한 LLM 출구. 최소 와이어: [`deploy/docs/llm-gateway.md`](deploy/docs/llm-gateway.md) · `deploy/k8s/llm-gateway/` · `check-llm-gateway.sh` |
| 공유 crate | §1 #23. 소비 crate=`nopsy-common`·`nopsy-guardrail`·`nopsy-cache`. `nopsy-route`는 소비하지 않음. git=`https://github.com/didim-app-team/nopsy.git` + `rev`/tag 핀(브랜치 추적 금지). 로컬 `[patch]`는 gitignore `.cargo/config.toml` 또는 `--config`만. 이미지 빌드는 그 git fetch를 포함한다 |
| 2단 라우팅 | Aura가 `nopsy-common` trait을 구현한다. 1단이 해석된 모델을 고른다. `providers[]` Fallback·circuit은 그다음 Aura가 소유한다. `408`·`429` 외 업스트림 `4xx`는 폴백하지 않고 바로 반환. 2단은 지금 시도하는 공급자 URL만 고른다. `aura + nopsy`에서 Nopsy면 Aura 2단은 Nopsy URL만 보고 Pod 선택은 Nopsy 2단 |
| 캐시 | `nopsy-cache` 프로파일 `aura`. 현행 exact-match 전부: 해석된 모델 키, `temperature` 생략 캐시, `length`만 미저장, `tool_calls` 저장, stream은 키에 없음, hit는 JSON, Fallback 저장. lab=메모리 L1. 다중 레플리카 L2=Aura Valkey. L3·semantic 비채택. NATS KV는 응답 캐시 SoR가 아님 |
| `aura + nopsy` 홉 | 테넌트별 Nopsy VirtualKey Secret(요청마다 파일을 다시 읽음). 매핑 없으면 `403`. `allowed_models`에 실제 모델 이름. `vault_roundtrip: false`. `chat`·`embeddings` 동일 홉. Aura가 Vault 왕복·ML·출력 복원. Nopsy는 검사·차단만. 모델 목록은 Nopsy `GET /v1/models`의 실제 이름만. 홉에 `aura-auto`·Nopsy 가상 모델 이름은 넣지 않음. `4xx`(`408`·`429` 제외)는 외부 API로 폴백하지 않음. embeddings 홉의 가상 모델 검사 `GET /v1/models` `401`·`403`도 그 상태로 반환. 캐시 적중 시 Nopsy 미호출. Function egress는 LLM Gateway만. llm-gateway egress는 Nopsy Service 허용. Nopsy 응답 헤더는 Phoenix에 기록. `kind: nopsy`는 EngineBook `/metrics` 폴링 제외. 홉 미디어는 Nopsy `mm_limits`. hop-only chat 본문은 Nopsy JSON 64 MiB이며 Aura 72 MiB를 쓰지 않음. 홉 스키마 정본은 Nopsy 저장소 `ARCHITECTURE.md` §3.13 |

프로파일 주인:

| 프로파일 | 1단 `ModelRouter` | 2단 `EndpointRouter` | 가드레일·캐시 |
|----------|-------------------|----------------------|---------------|
| `nopsy only` | Nopsy 가상 모델 | Nopsy health/static | Nopsy |
| `aura only` | Aura가 `nopsy-common` trait으로 `aura-auto`·해석된 모델을 고름 | Aura가 지금 시도하는 공급자 URL. Fallback·circuit은 Aura | Aura가 `nopsy-guardrail`·`nopsy-cache` 사용. 캐시 프로파일 `aura`. 이미지는 `validate_images`: 기본은 `data:`만, `providers.json` `allowed_image_hosts`의 `https` 호스트만 원격 허용, Chat 첨부 10장·5 MiB |
| `aura + nopsy` | Aura가 Nopsy 모델 또는 외부 API를 고름 | Aura는 지금 시도하는 목적지 URL만. Nopsy면 Pod 선택은 Nopsy 2단 | 앞문 Aura가 캐시·Vault 왕복·ML. Nopsy 캐시는 끔. Nopsy는 검사·차단만 |

외부 API는 `aura only`·`aura + nopsy`의 업스트림 목적지다. 배포 프로파일 행이 아니다.

M3 최소 경로·Function 클라이언트 egress 가드: [`deploy/docs/llm-gateway.md`](deploy/docs/llm-gateway.md) · `deploy/k8s/llm-gateway/` · `check-llm-gateway.sh`.  
M5 Fallback + 테넌트 과금 대시보드: [`deploy/docs/llm-gateway-fallback-billing.md`](deploy/docs/llm-gateway-fallback-billing.md) · `check-llm-gateway-fallback-billing.sh`.  
M5.1 콘텐츠 라우터(휴리스틱): [`deploy/docs/llm-gateway-router.md`](deploy/docs/llm-gateway-router.md) · `check-llm-gateway-router.sh`.  
M5 response exact-match cache: [`deploy/docs/llm-gateway-cache.md`](deploy/docs/llm-gateway-cache.md) · `check-llm-gateway-cache.sh`.  
M5 테넌트 하드 $ budget: [`deploy/docs/llm-gateway-budget.md`](deploy/docs/llm-gateway-budget.md) · `check-llm-gateway-budget.sh`. live provider 배선 고도화·학습형 분류기·NATS KV 본배선·Admin 한도 UI는 후속.  
공유 crate 소비·프로파일 배선은 git `rev` `64b9939`로 핀한다. 로컬 `[patch]`는 gitignore `.cargo/config.toml`만 쓰고 Cargo.toml에 커밋하지 않는다. 일정은 [ROADMAP.md](ROADMAP.md) «후속. Nopsy 공유 crate 소비».

### 9.5 콜드스타트 · Warm Pool SLA

| 경로 | 목표 |
|------|------|
| async MQT 콜드 | p95 < **15s** (M0 베이스라인, 백그라운드 허용) |
| sync RPC Warm Pool | 단일 홉 p95 ≪ 1s; **연쇄(resolve+recall+mcp) p95 < 1~2s** |
| 대화 턴 체감 | 첫 `token` 프레임까지 — DESIGN SLO(동기 Warm + LLM TTFB). async agent 콜드가  crit path에 있으면 **minReplicas≥1** 또는 프리워으로 완화 |

### 9.6 PostgreSQL HA / DR

| 항목 | 계약 |
|------|------|
| 토폴로지 | **Multi-AZ** 단일 논리 클러스터(CNPG/동등). “디스크 1장” 단일 장애점 금지 |
| Read | recall·읽기 많은 경로 **Read Replica** 오프로드 가능(쓰기 `svc-memory`는 primary). 앱은 **RO Pooler**만 — `-ro` Service 직접 연결 금지(§2.1) |
| 백업 | **PITR** 연속 백업(Barman Cloud object store). **RPO ≤ 5m · RTO ≤ 1h** — 토폴로지 [`deploy/docs/pg-ha-pitr-topology.md`](deploy/docs/pg-ha-pitr-topology.md). **M4 확정**(lab drill #1 충족) [`deploy/docs/pg-pitr-drill.md`](deploy/docs/pg-pitr-drill.md) · `check-pg-pitr-drill.sh` |
| 훈련 | 정기 복구 드릴(**분기 1회 이상**) + 스택변경 후 ≤14일 — 캘린더 [`deploy/docs/pg-pitr-drill-calendar.md`](deploy/docs/pg-pitr-drill-calendar.md) · `check-pg-pitr-drill-calendar.sh`. M4 lab-1=2026-Q4 시드; cluster(CNPG/Barman) 선호·lab 허용 |

### 9.7 DLQ · Poison Pill

§3.2 MaxDeliver + `AURA_DLQ`(적재=**① Term**) + Replay 도구([`deploy/docs/dlq-replay.md`](deploy/docs/dlq-replay.md) · `check-dlq-replay.sh`). 모니터링: DLQ depth 알림. 자동 replay 루프·Advisory 이관 금지.

### 9.8 도구 실행 승인 (HITL) · 거버넌스

| 규칙 | 내용 |
|------|------|
| 정책 | `control_tool_policies`(플랫폼·테넌트) · 모드 `auto`/`required`/`deny` · 등급 `low`~`critical`(표시·감사용) · 에이전트 `cfg.tools[].approval_required`는 조임만 · 미등록=`auto` · 조회 실패=거부 |
| 게이트 | 1차 `agent_invoke` 플랫폼 MCP 호출 경로(서브에이전트 포함) · 2차 `mcp_invoke` 승인 증명 검증 · `deny`는 LLM 도구 목록에서 제거 |
| 증명 | Gateway가 Ed25519 서명 · `run_id`·`tool_call_id`·서버 버전·도구·**JCS 인자 해시**·결정자·`exp ≤ 120s`·`jti` · 검증=공개키만 |
| 대기 | 1단계 in-process(`timeout_s` 기본 60s · Function `functionTimeout` 내) · 2단계 AG-UI interrupt·resume(`agent_checkpoints`) |
| 비대화형 | `required` 도구는 `approval_required_noninteractive`로 거부 · **평가 principal** 예외(사람 승인 없이 통과 · `deny`는 유지) |
| 감사 | `aura.events.agent.hitl.{requested,decided,expired}` → `svc-control` consumer → `control_audit`(`detail` = 해시·식별자만) |
| 롤아웃 | `AURA_HITL_ENFORCE` = `off` → `shadow` → `on` (클러스터 공통 · 미등록=`auto`라 정책을 등록한 테넌트만 영향) |
| 투명성 | AG-UI `REASONING_*` 이벤트(3단계 · 공급자 요약 제공 시 · 테넌트 표시 옵션) |

설계 정본: [`deploy/docs/hitl-approval.md`](deploy/docs/hitl-approval.md).

### 9.9 에이전트 관측 · 평가 (Phoenix + DeepEval)

| 규칙 | 내용 |
|------|------|
| 수집 | `aura-otlp-ingester`(Rust · ns `aura`) — NATS Core `aura.otel.traces` queue-group 구독 · 상한 `mpsc`+더블 버퍼 · 런타임 `sqlx::query`+`PgPool`(Pooler) 벌크 INSERT로 `phoenix` 스키마 적재 · 5일 보존 삭제 단독 수행 |
| 백엔드 | Arize Phoenix self-hosted · 버전 핀 · 포크 금지 · **스팬 비수신 · 기본 1대** · 내장 보존 삭제 비활성(`PHOENIX_DEFAULT_RETENTION_POLICY_DAYS=0`) · 인젝터는 핀한 `alembic_version`과 다르면 적재 중단 · 데이터셋·실험·평가 annotation 쓰기는 Phoenix 실험 API(DeepEval 확장) |
| 전송 | 컴포넌트 → NATS Core **`aura.otel.traces`**(JetStream 금지 · protobuf 배치 ≤512 KiB) → 인젝터 · Collector 없음 · 비동기 배치 · 큐 초과·점검 시 **드롭**(요청 경로 비차단) · `llm-gateway`도 `aura-nats` 발행 사용 |
| 전파 | 실행 메시지(`aura.tasks.*`·`aura.rpc.*`·내부 HTTP)에는 W3C `traceparent` 헤더만 전파 — 스팬 수집 채널(`aura.otel.traces`)과 분리 |
| 계측점 | Gateway 런 루트 스팬 → `agent_invoke` agent 스팬 → MCP 호출별 tool 스팬 → `mcp_invoke` 스팬 · LLM 스팬은 LLM Gateway만 · 브리지는 `traceparent` 중계만(스팬 없음 · Fission Router가 덮어쓰므로 `x-aura-traceparent`에도 실어 Function은 이쪽을 먼저 읽음) · 번들 코드는 exporter에 접근하지 않는다 |
| 테넌트 | Phoenix project = `tenant_id` (NATS 헤더 `x-project-name`) · UI·API는 **플랫폼 ops 전용** |
| 저장 · 보존 | `aura-pg` 스키마 `phoenix`(Pooler 경유 · 테이블 정본=핀한 Phoenix 모델) · **트레이스만** 5일(인젝터만 삭제 · Phoenix 보존 삭제 비활성) · 데이터셋·실험·평가 결과는 자동 삭제하지 않음(ops가 필요 시 삭제) · 백업 대상 아님(물리 WAL 혼입은 감수) · 스키마 복구 정책은 운영 후 재결정 |
| 속성 | §9.2 허용 목록 확장(LLM·엔진 스냅샷·MCP 요약) · 필수 `aura.tenant_id`/`aura.session_id`/`aura.run_id` |
| 원문 | `input.value`·`output.value`·`llm.*_messages.*`는 **테넌트 opt-in만**(SoR `tenant_meta.capture_content` → agent resolve → LLM Gateway 헤더 `x-aura-capture-content`) · 시크릿 패턴 가림 + 길이 절삭 |
| LLM | LLM Gateway가 LLM 스팬 단일 계측점(TTFT·TPOT·토큰·라우트·엔진 스냅샷) · 엔진 vLLM/SGLang/ollama |
| 평가 | DeepEval은 ns `aura` Job · Judge 호출도 LLM Gateway 경유 · 에이전트 실행 트레이스는 기존 수집 경로 · DeepEval 지표는 Phoenix 실험 annotation으로 별도 기록(`trace_id`로 연결) · 메트릭은 DeepEval 제공분·custom 전부 · 평가 principal은 HITL `required`를 통과 · Gateway는 Job SA TokenReview로 평가 런 출처를 확인 · 평가 턴은 Chat History·memory capture에 남기지 않음 |

설계 정본: [`deploy/docs/agent-observability-phoenix.md`](deploy/docs/agent-observability-phoenix.md).

> **구현 상태 (2026-12-23):** 인젝터·exporter(3언어)·전파·스팬·Phoenix 매니페스트는 랩에 적용했다 · 원문 opt-in = `tenant_meta.capture_content`(기본 off · Admin API + Tenant 화면 토글).

---

## 10. 범위 밖 (초기)

LLM **가중치 서빙**/vLLM 운영, 사용자 Chat UI 풀스택, 헬프데스크 티켓 FSM, path-graph/VFS 통째 이식.

**NATS Account 격리**는 출시 후 검토. **Fair Queue(§2.2)·LLM Gateway(§9.4)·샌드박스(§9.1)·mTLS·GDPR erase·PG HA·DLQ**는 출시 전 범위다.
