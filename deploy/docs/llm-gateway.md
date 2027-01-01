# LLM Gateway 최소 (M3 · §9.4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4.  
내부: [`../../services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md).  
샌드박스 Egress: [`egress-block-verify.md`](egress-block-verify.md) · NP peer `app: aura-llm-gateway`.

**이 문서 범위:** Function Egress는 Gateway만 · `POST /v1/chat/completions` · 테넌트 rate limit · circuit breaker · 토큰·비용 로그.  
**M5 확장:** Fallback + 테넌트 과금 대시보드 → [`llm-gateway-fallback-billing.md`](llm-gateway-fallback-billing.md).  
**M5 cache:** response exact-match → [`llm-gateway-cache.md`](llm-gateway-cache.md).  
**M5 budget:** 테넌트 하드 $ `max_budget`+`budget_duration` → [`llm-gateway-budget.md`](llm-gateway-budget.md).  
**Non-goals:** live 공급자 키 CI 필수 · 모델 가중치 호스팅 · F1 · semantic cache. (NATS mTLS·시크릿 mask/TTL → [`nats-mtls-secrets.md`](nats-mtls-secrets.md).)  
**계획:** Nopsy 공유 crate 소비와 `aura + nopsy` 홉은 [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4. Function egress는 LLM Gateway만 유지하고, llm-gateway egress에 Nopsy Service를 연다. 현행 배포 와이어는 이 문서 그대로다.

---

## 집행 위치

1. Function / `agent_invoke` / `memory_capture` → **`createLlmGatewayClient`** (`baseUrl` = `http://aura-llm-gateway…:8080`만 허용).
2. Gateway: `X-Aura-Tenant-Id` + body → Token Bucket → circuit → injectable provider.
3. 공급자 직접 URL(`api.openai.com` 등) → 클라이언트 **생성 거부** (`provider_direct_forbidden`) + 샌드박스 NP **deny**.
4. 성공 시 usage 로그: `tenant_id` · tokens · `cost_usd` (과금 SoR 아님; 이상 탐지용).

---

## HTTP

| 메서드 | 경로 | 성공 | 거부 |
|--------|------|------|------|
| `POST` | `/v1/chat/completions` | **200** chat.completion | **400** validation · **429** `rate_limited` · **503** `circuit_open` · **502** provider |
| `POST` | `/v1/embeddings` | **200** embeddings list | **400** `input_required`·`input_invalid`·`too_many_inputs`(64개 초과)·`model_not_available`(설정과 다른 모델) · **402** 예산 · **422** `input_rejected`(너무 긴 글 — 재시도 무의미) · **429** · **502** provider · **503** `embeddings_not_configured` |
| `GET` | `/healthz` | **200** `ok` | — |

기본 쿼터: rate **20**/s · burst **40**.

---

## 배포

| 항목 | 값 |
|------|-----|
| Service DNS | `aura-llm-gateway.aura.svc.cluster.local:8080` |
| Deployment | `deploy/k8s/llm-gateway/` · **replicas ≥ 2** · label `app: aura-llm-gateway` |
| Provider catalog | ConfigMap `aura-llm-gateway-providers` · kinds `stub` `ollama` `openai` `vllm` `sglang` · lab chat `vllm` `gemma-4-12b-it` @ `infra-llm-gemma.infra.svc:8000/v1` · lab `embeddings`=`BAAI/bge-m3` @ `infra-embedding.infra.svc/v1` (TEI) |
| 메모리 임베딩 | [`memory-embedding.md`](memory-embedding.md) |
| PG / MQT | 없음 |

---

## 검증

```bash
bash deploy/scripts/check-llm-gateway.sh
cargo test -p aura-llm-gateway
cargo test -p aura-llm-gateway                  # server parity
```

M3 성공 기준: **LLM 직접 호출 없음** — 클라이언트 가드 + NP allowlist peer.
