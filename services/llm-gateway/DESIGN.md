# LLM Gateway (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #17 · §9.4 · Function→공급자 **직접 금지**.  
일정: [ROADMAP.md](../../ROADMAP.md) M3 최소 · **M5 Fallback + 테넌트 과금 대시보드** · **M5.1 콘텐츠 라우터**.  
와이어: [`deploy/docs/llm-gateway.md`](../../deploy/docs/llm-gateway.md) · [`deploy/docs/llm-gateway-fallback-billing.md`](../../deploy/docs/llm-gateway-fallback-billing.md) · [`deploy/docs/llm-gateway-router.md`](../../deploy/docs/llm-gateway-router.md) · [`deploy/docs/llm-gateway-cache.md`](../../deploy/docs/llm-gateway-cache.md) · [`deploy/docs/llm-gateway-budget.md`](../../deploy/docs/llm-gateway-budget.md).  
Egress NP: [`deploy/docs/egress-block-verify.md`](../../deploy/docs/egress-block-verify.md) (`app: aura-llm-gateway`).

**이 문서 범위:** OpenAI 호환 `POST /v1/chat/completions` · 테넌트 rate limit · provider circuit · **ordered Fallback** · **`aura-auto` 휴리스틱 티어 라우팅** · **exact-match `ResponseCache`**(`aura.cache`) · **하드 $ budget**(`max_budget`+`budget_duration` → 402) · usage/cost 로그 · **`GET /v1/billing/usage`** · Function 클라이언트 egress 가드.  
**Non-goals:** live provider API 키를 CI PASS 조건으로 두지 않음 · 가중치 서빙 · PG/외부 invoice ledger · SPA/Admin 한도 UI · 학습형 분류기 · 품질 cascade · 전 트래픽 강제 라우팅 · **semantic cache**.  
**공유 crate:** Nopsy `nopsy-guardrail`·`nopsy-cache`를 소비한다. 라우팅은 `nopsy-common` trait을 이 서비스가 구현하고 `nopsy-route`는 쓰지 않는다. 계약은 [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #23 · §9.4. crate 내부 설계는 Nopsy `crates/nopsy-guardrail/DESIGN.md`·`nopsy-cache/DESIGN.md`.

---

## 경계

| 항목 | 값 |
|------|-----|
| 역할 | Function·`agent_invoke`/`memory_capture` 등 → **클러스터 LLM Gateway만** → 공급자 |
| 실행 계급 | Deployment (`aura-llm-gateway`) · **lab replicas=1**(목표≥2). Fission MQT / scale-to-zero **금지** |
| 이미지 | `aura/llm-gateway:local` · **Rust** `src/` (`aura-llm-gateway`) · distroless · `dev.orbstack.icon` |
| 클라이언트 | `clients/client.js` / `clients/client.py` (Function egress 가드) |
| PG | **없음** |
| 라벨 | `app: aura-llm-gateway` (샌드박스 NP allow peer) |
| 금지 | Function→`api.openai.com` 등 공급자 **직접** (`client.js` + NP) |

---

## HTTP 표면

| 메서드 | 경로 | 의미 |
|--------|------|------|
| `GET` | `/healthz` | readiness |
| `POST` | `/v1/chat/completions` | 테넌트 쿼터 → (**`aura-auto`면 라우트**) → exact-match cache → **hard budget** → Fallback chain(circuit skip) → usage log |
| `POST` | `/v1/embeddings` | ConfigMap `embeddings` → OpenAI `POST {baseUrl}/embeddings` (미설정 시 **503** `embeddings_not_configured`) · 라우팅·Fallback 없음(모델이 다른 벡터를 섞지 않는다) · chat과 **별도** rate limit · 예산·과금은 공용 |
| `GET` | `/v1/models` | `kind: nopsy`이면 그 테넌트 VirtualKey로 Nopsy `GET /v1/models`. 매핑 없으면 **403** |
| `GET` | `/v1/billing/usage` | 테넌트별 tokens/`cost_usd` 집계 (`recorded_at_ms` — budget window와 동일 SoR) |

헤더: `X-Aura-Tenant-Id` (chat 필수). 선택 `X-Aura-Route-Pin: simple|medium|complex` (하향 금지).  
본문: `{ model, messages[] }` (OpenAI chat 최소) · 선택 `tools` / `tool_choice` / `max_tokens`(없으면 **4096** — «답변 길이»).  
성공 chat 응답에 `aura.fallback_used` · `aura.attempts[]` · `aura.cache`(`hit`/`key`/`kind: exact_match`) · (`aura-auto`면) `aura.route` · provider `tool_calls`/`finish_reason` 보존. Cache hit는 공급자·billing 재기록 생략.  
**스트리밍(`stream: true`):** 쿼터·라우트·cache·budget·billing은 위와 같고, 공급자에 `stream: true`(+`stream_options.include_usage`)로 요청해 받은 content 조각을 SSE로 바로 넘긴다 — `data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":…}}]}` 반복 → 마지막에 위와 같은 **완성 `chat.completion` 본문**(tool_calls·usage·aura) 한 번 → `data: [DONE]`. 조각이 하나도 나가기 전에 끝난 경우(에러·cache hit·tool_calls만 있는 답)는 비스트림과 **같은 JSON** 응답이다. Fallback은 **첫 조각 전까지만** — 조각이 나간 뒤 공급자가 끊기면 다음 공급자로 넘기지 않고(한 답에 두 모델 섞임 방지) 마지막 이벤트가 `{"error":"stream_interrupted","status":502}`. 공급자가 200으로 답했어도 스트림 안의 오류(`{"error":…}`), `[DONE]`·`finish_reason` 없이 끊긴 스트림, 답이 없는 JSON은 **실패**다 — 캐시에 넣지 않고 성공으로 과금하지 않는다. 호출자가 연결을 끊으면 공급자 호출도 끝낸다(499 `caller_gone` · Fallback·circuit 집계 없음 · 토큰은 입력 글자 수/4와 받은 조각 수로 어림해 기록). 단, 다음 조각이 올 때 끊으므로 첫 조각 전에는 계속 기다린다. 공급자가 SSE를 안 주면(JSON) 그 content를 `text_filter`에 넣는다. Hold-back 때문에 클라이언트 조각이 공급자 조각과 1:1이 아닐 수 있고, 조립된 content는 같다. 클라이언트는 `stream: true` + `onDelta`(js) / `on_delta`(py)로 받고, 응답 Content-Type이 `text/event-stream`이 아니면 기존 JSON으로 읽는다.  
예산 초과 → **402** `budget_exceeded`(+ `cost_usd`/`max_budget`/`budget_duration`) · 공급자 미호출. Rate limit은 **429** `rate_limited`.

**요청 크기 (`src/request.rs`):**

| 항목 | 값 | 근거 |
|------|----|------|
| chat 본문 | **72 MiB** (`aura only`·Nopsy 외 Fallback이 있는 혼합) · hop-only(`providers[]`가 전부 `kind: nopsy`)는 Nopsy JSON 기본 **64 MiB** | Chat 첨부 최대치 10개 × 5 MiB가 base64로 67 MiB, 나머지는 글과 도구 정의. 홉 미디어 한도는 Nopsy `mm_limits`. Aura 72 MiB는 hop-only에 적용하지 않음 |
| embeddings 본문 | 2 MiB | 글만 받음 |
| 동시에 들고 있는 큰 본문(2 MiB 초과) 합계 | **144 MiB** | 가장 큰 요청 2개. 2 MiB 이하는 세지 않고 기다리지도 않음 |
| 파드 메모리 상한 | **512Mi** | 요청 하나가 본문의 약 2배를 씀(파싱한 값 + 공급자에 보낼 본문) → 약 290 MiB + 여유 |

상한을 넘으면 **413** `request_too_large`(+ `max_bytes`), 20초 안에 자리가 나지 않으면 **503** `overloaded`, 본문이 60초 안에 다 오지 않으면 **408** `request_timeout`, JSON이 아니면 **400** `invalid_json`. 거절할 때도 본문을 끝까지 받아서 버린다 — 먼저 답하면 많은 클라이언트가 연결 끊김으로만 본다. 상한이나 동시 처리량을 바꾸면 파드 메모리도 함께 바꾼다(`tests/large_requests.rs`가 실제 최고 사용량을 매니페스트와 비교).

**답변 길이 (`src/providers.rs` `DEFAULT_MAX_OUTPUT_TOKENS`):** 기본 한도는 여기 한 곳에만 있다. agent와 memory는 `max_tokens`를 보내지 않는다.

| 항목 | 값 |
|------|----|
| 기본 한도 | **4096 토큰** — 한국어 약 7,000자(랩에서 1,024토큰이 약 1,825자) |
| 더 늘리지 않는 이유 | 한 턴은 120초 안에 끝나야 한다. 랩 모델은 토큰당 평균 약 11ms라 4096토큰에 약 46초가 걸리고, 도구를 쓰는 턴은 LLM을 여러 번 부른다 |
| 긴 입력과 겹칠 때 | vLLM은 입력 + 한도가 문맥 길이(랩 32,768)를 넘으면 거절하지 않고 한도를 남은 길이로 줄인다(v0.34.0 `get_max_tokens`). 거절하는 것은 입력만으로 문맥 길이를 넘거나 한도가 문맥 길이보다 클 때다. 문맥 길이가 4096 이하인 모델에는 기본값을 쓸 수 없다. 다른 공급자는 합이 넘으면 거절할 수 있으니 추가할 때 확인한다 |
| 한도에 걸린 답 | `finish_reason: "length"`를 그대로 넘기고 캐시에 넣지 않는다. 쓴 토큰은 과금한다 |

**로그:** `crates/aura-log`. 실패한 요청과 공급자 호출의 상태·오류 코드만 남긴다. 공급자의 오류 문장은 요청 내용을 인용할 수 있어 남기지 않는다.

---

## 콘텐츠 라우팅 (`src/router.rs`)

| 항목 | 값 |
|------|-----|
| 가상 모델 | `aura-auto`만 opt-in. 구체 model id는 핀(§1 #18 `cfg.model` 유지) |
| 분류 | 프로세스 내 휴리스틱(길이·code/math/다단계 키워드·턴 수·tool 흔적). **추가 LLM 호출 없음** |
| 티어 | `simple` < `medium` < `complex` |
| 매핑 | ConfigMap `routing.tiers` · 빈 티어는 상위→하위 escalate |
| Pin | 호출자 헤더/`route_pin` — sticky replica·PG 금지 |
| Fallback | 라우팅 **이후** 기존 `providers[]` 체인 |

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib.rs` | `chat_completions` · `chat_completions_stream`(첫 조각 전까지만 Fallback) · billing · circuit · rate limit · cache · budget hook |
| `src/stream.rs` | `StreamAccumulator` — 공급자 SSE 줄 → content 조각 + tool_calls·usage 조립 |
| `src/stream_tests.rs` | 스트리밍 조각·Fallback 경계·누적기 테스트 |
| `src/cache.rs` | `ResponseCache` · `exact_match_cache_key`(`nopsy-cache` 프로파일 `aura`) · TTL 300s (lab/CI 메모리 L1; 다중 레플리카는 Aura Valkey L2) |
| `src/nopsy_pipe.rs` | JSON → `CanonicalRequest` · `nopsy-guardrail` 입력/출력 · Aura `ModelRouter`/`EndpointRouter` |
| `src/hop.rs` | `kind: nopsy` · 테넌트 VirtualKey · `Cache-Control: no-store` · `GET /v1/models` |
| `src/budget.rs` | `TenantBudgetBook` · `max_budget`+`budget_duration` · `cost_usd_since` 축 · 402 `budget_exceeded` |
| `src/providers.rs` | ConfigMap `providers.json` → `OpenAiCompatProvider`(ollama/…) · stub fallback |
| `src/router.rs` | `aura-auto` 휴리스틱 · pin 하향 금지 |
| `src/request.rs` | `BodyReader` — 본문 크기 상한 · 큰 본문의 동시 처리량 |
| `src/main.rs` | axum HTTP · `AURA_LLM_PROVIDERS_FILE` 로드 · `ResponseCache` · `TenantBudgetBook` · `stream: true` SSE 응답 |
| `tests/large_requests.rs` | 실제 바이너리 — 최대 첨부 · 초과 · 동시 요청의 최고 메모리 · 로그 |
| `src/parity_tests.rs` | Node selftest 패리티 |
| `src/telemetry.rs` | LLM 스팬(`llm.chat_completions` · 부모=요청 `traceparent`) · TTFT/TPOT · 엔진 스냅샷 `EngineBook`(provider별 `/metrics` 백그라운드 폴링 · vLLM/SGLang · `AURA_LLM_ENGINE_METRICS_MS` 기본 1000 · 0=끔) · 원문은 `x-aura-capture-content: true`일 때만 — [`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §3.1·§3.2. `NATS_URL`이 있으면 백그라운드로 연결해 `aura.otel.traces`로 보낸다(연결 전·실패 시 스팬 없음 · 요청 경로는 막지 않음) |
| `clients/client.js` / `clients/client.py` | Function egress 가드 · `chatCompletions` / `chat_completions` · `X-Aura-Route-Pin` · 추적 헤더 `traceparent`·`X-Aura-Session-Id`·`X-Aura-Run-Id`(요청 필드 `traceparent`·`session_id`·`run_id`) · 기본 transport=js `fetch` / py `httpx.AsyncClient`(sync http 금지) · `stream`+`onDelta`/`on_delta` SSE 수신(`consumeChatSse`/`consume_chat_sse`) · `client.selftest.js` · `client-stream.selftest.js` · `test_client.py` |

기본 쿼터: rate **20**/s · burst **40** (`DEFAULT_RATE_PER_SEC` / `DEFAULT_BURST`).  
Circuit: provider별 연속 장애 **5**회 → **30**초 차단 (`DEFAULT_CIRCUIT_FAILURES` / `DEFAULT_CIRCUIT_COOLDOWN_MS`) · 성공하면 0으로 · 차단이 끝나면 다시 호출하고 또 실패하면 바로 다시 차단(동시 시험 요청 수 제한 없음). 스트림·비스트림 공용 · 파드별 메모리 상태 · embeddings 미적용. 장애 = 연결 실패·타임아웃·5xx·408·429·응답 해석 실패·스트림 끊김. 그 밖의 4xx(`provider_rejected`)는 그 요청만의 문제라 세지 않는다(한 테넌트의 잘못된 요청이 모두를 막지 않게). 상태 키는 provider `name`(없으면 `kind`)이므로 이름이 겹치면 차단도 함께 걸린다.  
Deps: ConfigMap `providers[]` (또는 단일 `provider`) · `fallbackModels` · `routing` (`tiers`) · 선택 `budget` (`max_budget`/`budget_duration`/`tenants`).

---

## Provider catalog (ConfigMap)

라우팅만 ConfigMap `aura-llm-gateway-providers` 키 `providers.json`. API 키는 Secret이고, 항목의 `apiKeyEnv`가 그 env 이름을 가리킨다. 가중치 호스팅은 하지 않는다. 파일이 없으면 프로세스 기본은 stub (CI). lab ConfigMap 기본은 `kind: vllm`, `model: gemma-4-12b-it`, `baseUrl: http://infra-llm-gemma.infra.svc.cluster.local:8000/v1` (클러스터 내 vLLM · ns `infra`).

| kind | 호출 | 기본 `baseUrl` | 기본 model |
|------|------|----------------|------------|
| `stub` | 프로세스 내 | — | — |
| `ollama` | OpenAI `POST {baseUrl}/chat/completions` | `http://ollama.aura.svc.cluster.local:11434/v1` | 요청 model |
| `openai` | 동일 | `https://api.openai.com/v1` | 요청 model |
| `vllm` | 동일 (기본 포트 **8000**) | `http://vllm.aura.svc.cluster.local:8000/v1` | 요청 model |
| `sglang` | 동일 (기본 포트 **30000**) | `http://sglang.aura.svc.cluster.local:30000/v1` | 요청 model |
| `nopsy` | OpenAI `POST {baseUrl}/chat/completions` · 테넌트 VirtualKey · `Cache-Control: no-store` | 설정 `baseUrl` | 요청 model |

`model`이 있으면 그 provider는 요청 model 대신 고정한다. 순서 = Fallback 순서.

선택 키 `embeddings`: `{ name?, kind, model, baseUrl?, apiKeyEnv? }`. lab 기본은 `openai` / `BAAI/bge-m3` / `http://infra-embedding.infra.svc.cluster.local/v1` (TEI · 활성 임베딩 핀과 동일). 선택 `usdPerMillionTokens`(기본 0)로 과금 단가를 정한다. 코드 `src/embeddings.rs`.

선택 키 `routing.tiers`: `{ simple, medium, complex }` → model id.

---

## 공유 crate 소비

프로파일 주인 표의 정본은 [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4.

| 프로파일 | 1단 `ModelRouter` | 2단 `EndpointRouter` | 가드레일·캐시 |
|----------|-------------------|----------------------|---------------|
| `aura only` | 이 서비스가 `nopsy-common` trait으로 `aura-auto`·해석된 모델을 고름 | 지금 시도하는 공급자 URL. Fallback·circuit은 이 서비스 | `nopsy-guardrail`·`nopsy-cache`. 캐시 프로파일 `aura` |
| `aura + nopsy` | Aura가 Nopsy 모델 또는 외부 API를 고름 | Aura는 지금 시도하는 목적지 URL만. Nopsy면 Pod 선택은 Nopsy 2단 | 앞문 Aura가 캐시·Vault 왕복·ML. Nopsy 캐시는 끔. Nopsy는 검사·차단만 |

외부 API는 위 두 프로파일의 업스트림 목적지다.

- 의존: `nopsy-common`·`nopsy-guardrail`·`nopsy-cache` git `https://github.com/didim-app-team/nopsy.git`와 `rev`/tag 핀. 브랜치 추적 금지. 로컬 `[patch]`는 gitignore `.cargo/config.toml` 또는 `--config`만. 이미지 빌드는 그 git fetch를 포함한다. 현재 핀은 추출 crate가 있는 `64b9939`다.
- 어댑터: inbound JSON을 `CanonicalRequest`로 바꾼다. 큰 첨부 본문은 복사하지 않고 요청 JSON을 제자리에서 옮긴다. 라우팅·캐시 키 계산도 이미지 JSON을 다시 복제하지 않는다. Aura edition은 2021, Nopsy crate는 2024이며 rust-version은 둘 다 1.94다. Cargo.lock의 nopsy git 패키지에는 `source`가 있어야 `cargo fetch --locked`가 통과한다.
- rate·circuit·`$` 예산·Phoenix·billing·`providers[]` Fallback은 이 서비스에 남긴다. `408`·`429` 외 `4xx`는 다음 공급자로 넘기지 않는다. Nopsy 홉의 `408`·`429`·`5xx`는 다음 `providers[]` 후보로 넘어간다. 2단은 Fallback이 고른 현재 공급자 URL만 본다. `aura.route` 필드는 이 서비스 1단이 채운다.
- `nopsy-cache` 프로파일은 `aura`다. 현행 exact-match 전부(해석된 모델 키, `temperature` 생략 캐시, `length`만 미저장, `tool_calls` 저장, stream은 키에 없음, hit는 JSON, Fallback 저장, `aura.cache` 표식)를 유지한다. lab는 메모리 L1, 다중 레플리카는 `AURA_LLM_CACHE_VALKEY_URL`의 Aura Valkey L2. L3는 켜지 않는다.
- 가드레일은 `nopsy-guardrail`이다. chat 앞문에서 `validate_images`를 호출한다. `providers.json` `allowed_image_hosts`는 선택이며 생략하면 비어 `data:` URI만 통과하고, 원격 URL은 `403` `image_host_not_allowed`. 목록에 있는 `https` 호스트만 내려받아 `data:`로 바꾼다. 한도는 Chat 첨부 10장·장당 5 MiB이며 Nopsy `DEFAULT_LIMITS` 4장은 쓰지 않는다. hop-only여도 Aura가 SSRF를 검사하고, 장수·픽셀 `mm_limits`는 Nopsy가 홉에서 적용한다. `check_input`은 chat/embeddings 경로에서, 출력은 `text_filter`를 델타에 물린다. Hold-back은 마지막 ASCII 단어를 구분자·종료 전까지 보류한다. Aura가 Vault 가명화·복원과 ML을 소유한다. `providers.json` `guardrail_ml`이 있으면 ML을 켜고, 모델·런타임을 못 읽으면 기동을 실패시킨다. Nopsy 홉 키는 `vault_roundtrip: false`. 스트림 중 차단은 기존 스트림 오류 이벤트다.
- 테넌트→VirtualKey 토큰은 `AURA_NOPSY_KEYS_FILE`이며 요청마다 파일을 다시 읽는다. 파일이 없거나 JSON이 아니면 맵을 비운다. 매핑이 없으면 `403`. Deployment는 Secret `aura-llm-nopsy-keys`를 `/etc/aura/nopsy-keys`에 optional로 마운트한다. 매핑 파일은 `{"tenants":{"<tenant>":"nopsy_vk_<id>_<secret>"}}` 또는 테넌트 객체. 홉 키 `allowed_models`는 실제 모델 이름. 홉 요청 `model`은 Aura 1단이 고른 실제 이름이며 `aura-auto`와 Nopsy 가상 모델 이름은 넣지 않는다. `kind: nopsy`는 `providers.json`의 `model` 핀을 쓰지 않고 그 실제 이름을 보낸다. Nopsy 가상 모델 이름은 `400`. Aura `GET /v1/models`는 그 키의 Nopsy 목록에서 가상 모델을 빼고 실제 이름만 돌려준다. chat·embeddings 동일 홉. `stream: true` chat도 같은 VirtualKey·`Cache-Control: no-store`·실제 모델 이름을 쓴다. embeddings에서 Nopsy `408`·`429` 외 `4xx`는 그대로 반환한다. 가상 모델 검사로 부르는 Nopsy `GET /v1/models`의 `401`·`403`도 embeddings에서 `502`가 아니라 그 상태다. 다른 공급자의 `400`·`413`·`422`는 기존대로 **422** `input_rejected`. 홉 미디어는 Nopsy `mm_limits`(없으면 `DEFAULT_LIMITS`). hop-only chat 본문 상한은 Nopsy JSON 기본 64 MiB이며 Aura 72 MiB를 쓰지 않는다. 혼합 Fallback은 Chat 첨부 때문에 앞문 읽기를 72 MiB로 두고, Nopsy가 홉에서 64 MiB·`mm_limits`를 적용한다. `kind: nopsy`는 EngineBook `/metrics` 폴링에서 제외. Nopsy 응답 헤더는 Phoenix에 기록. PII가 Vault로 바뀐 요청은 캐시하지 않는다.
- 로컬 라이브 홉: 형제 `../nopsy`의 실제 `nopsy-gateway`와 mock 업스트림에 `aura-llm-gateway`를 붙여 검사한다. 홉 키는 `vault_roundtrip: false`·`semantic_cache_enabled: false`. Aura 매핑 없음 `403`, Nopsy 토큰 없음·틀린 시크릿 `401`, Aura가 `Cache-Control: no-store`를 보내고 Nopsy 캐시는 `BYPASS`, Aura가 Vault 토큰을 보내고 응답에서 복원, 홉 키에 남은 원문 PII는 chat·embeddings 모두 Nopsy가 `400`, Aura 캐시 hit는 Nopsy 미호출, `aura.nopsy.backend_pool`은 Nopsy 2단 풀, `aura-auto` 홉은 해석된 실제 모델 이름, Nopsy 가상 모델은 Aura `GET /v1/models`에 없고 홉하면 `400`. `stream: true` 홉도 VirtualKey·`no-store`·실제 모델 이름을 보낸다. embeddings 홉도 VirtualKey·`no-store`를 보내고, 틀린 VirtualKey는 Nopsy `GET /v1/models` `401`을 `502`로 바꾸지 않는다. hop-only 원격 이미지 URL은 Aura가 `403` `image_host_not_allowed`로 막고 Nopsy를 부르지 않는다. CI에는 형제 저장소가 없어 라이브 단계는 건너뛴다.

---

## Commands

```bash
bash deploy/scripts/build-gateway-images.sh
bash deploy/scripts/check-llm-gateway.sh
bash deploy/scripts/check-llm-gateway-fallback-billing.sh
bash deploy/scripts/check-llm-gateway-router.sh
bash deploy/scripts/check-llm-gateway-cache.sh
bash deploy/scripts/check-llm-gateway-budget.sh
bash deploy/scripts/check-llm-gateway-nopsy-hop.sh
cargo test -p aura-llm-gateway
docker build -f services/llm-gateway/Dockerfile -t aura/llm-gateway:local .
node services/llm-gateway/clients/client.selftest.js
python -m pytest services/llm-gateway/clients/test_client.py
bash deploy/scripts/check-llm-gateway.sh
```
