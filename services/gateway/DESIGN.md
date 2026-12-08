# Gateway (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #13 · #16 · §2 · §2.2 · §3.5 · §7.  
일정: [ROADMAP.md](../../ROADMAP.md) — AG-UI 풀스택 B+.  
와이어: [`deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md) · [`deploy/docs/gateway-fair-queue.md`](../../deploy/docs/gateway-fair-queue.md).

**이 문서 범위:** `run_id`(UUIDv7) · principal · **AG-UI pass-through(+seq/`after_seq`)** · 레거시 Aura 번역(이행기) · **`aura.control` 업링크** · Token Bucket + max_inflight · terminal/`cancel` `release` · **`aura.rpc.gateway.quota` Service HTTP** (`POST /rpc` peek/reset).  
**Non-goals:** live NATS JetStream KV · F1 subject 샤딩 · live LLM · `mcp_invoke` · UX JetStream화 · Gateway의 `aura.rpc.*` 직접 구독(브리지만).  
우회 재확인: [`../agent-invoke/DESIGN.md`](../agent-invoke/DESIGN.md) (`rateLimiter` 주입).

---

## 경계

| 항목 | 값 |
|------|-----|
| 역할 | 쿼터 → resolve `runtime` stamp → `run_id` → `aura.tasks.agent.invoke` publish; `aura.stream` AG-UI(+seq) pass-through(누락 `seq`는 pump에서 단조 스탬프); 업링크→`aura.control.<run_id>` |
| 클라이언트 SoR | AG-UI (WS 양방향 권장 · SSE+POST · `?after_seq=`) |
| 하향 | Agent AG-UI emit 검증/중계 · 레거시 Aura는 이행기 번역 |
| 제어 | exact `aura.control.<run_id>` · cancel → agent + inflight release |
| 실행 계급 | **상시** Deployment · **ns `aura`** (HA ≥2). Fission **MQT** / **scale-to-zero** **금지** |
| 이미지 | `aura/gateway:local` · Rust distroless |
| PG | **없음** |
| 인가 | `run_id` 소유 principal만 구독·업링크 · Principal=`aura-principal` (`resolve_http_principal` · IdP 클라이언트 금지 · [`chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md)) |
| 스트림/제어 | exact `aura.stream.<run_id>` / `aura.control.<run_id>` — **와일드카드** 금지 |

---

## HTTP 표면

| 메서드 | 경로 | 의미 |
|--------|------|------|
| `POST` | `/rpc` (· `/`) | `aura.rpc.gateway.quota` · body `{op,tenant_id}` → peek/reset · rpc-bridge 전용 |
| `POST` | `/v1/agent/invoke` | quota → `run_id` → publish → **202** / **429** |
| `GET` | `/v1/runs/:run_id/events` | SSE · AG-UI 하향 · `?after_seq=` replay |
| `GET` | `/v1/runs/:run_id/ws` | WebSocket · AG-UI 양방향 |
| `POST` | `/v1/runs/:run_id/control` | 업링크(SSE 클라이언트) → `aura.control` |

---

## 모듈

| 파일 | 역할 |
|------|------|
| `src/lib.rs` | submit/SSE/WS/control · authorize · release |
| `src/ag_ui.rs` | AG-UI pass-through · `stamp_missing_seqs` · SeqBuffer · RunAgentInput normalize · 레거시 번역 · uplink |
| `src/rate_limit.rs` | TenantRateLimiter · InflightReleaseOnce · SseCancelRelease |
| `src/main.rs` | axum · pump · NATS pub control |
| `src/parity_tests.rs` | UUIDv7 · 인가 · AG-UI 번역 · control · 429 |

---

## Commands

```bash
bash deploy/scripts/build-gateway-images.sh
bash deploy/scripts/check-gateway-sse-ws.sh
bash deploy/scripts/check-gateway-fair-queue.sh
bash deploy/scripts/check-gateway-quota-rpc.sh
bash deploy/scripts/check-gateway-inflight-release.sh
SMOKE_GATEWAY_AGENT_INVOKE_STATIC=1 bash deploy/scripts/smoke-gateway-agent-invoke.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh
SMOKE_GATEWAY_AFTER_SEQ_STATIC=1 bash deploy/scripts/smoke-gateway-after-seq.sh
bash deploy/scripts/smoke-gateway-after-seq.sh
cargo test -p aura-gateway
docker build -f services/gateway/Dockerfile -t aura/gateway:local .
```
