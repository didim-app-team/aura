# LLM Gateway response exact-match cache (M5 · §9.4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4 · §2.2.  
최소 경로: [`llm-gateway.md`](llm-gateway.md).  
내부: [`../../services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md).

**이 문서 범위:** 요청 해시 exact-match 캐시 · hit 시 공급자 미호출 · billing 재기록 없음 · 응답 `aura.cache` 표식.  
**Non-goals:** semantic/similarity cache · Redis를 큐/SoR로 사용 · 플랜/Admin UI · streaming SSE 본배선.  
**계획:** 공유 `nopsy-cache` 소비는 [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4. 켤 때 프로파일은 `aura`이며 아래 exact-match 규칙 전부(해석된 모델 키, `temperature` 생략 캐시, `length`만 미저장, `tool_calls` 저장, stream은 키에 없음)를 유지한다. 다중 레플리카 SoR는 Aura Valkey다. L3는 켜지 않는다. 현행 exact-match 동작은 이 문서 그대로다.

---

## 동작

1. Cache key = `sha256(tenant_id + resolved model + messages + tools/tool_choice/max_tokens/temperature)` — **tenant-scoped**.
2. **Hit** → provider chain 생략 · `BillingStore.record` 생략 · `aura.cache = { hit: true, key, kind: "exact_match" }`.
3. **Miss** → 기존 Fallback/circuit 경로 · 성공 시 캐시에 저장(한도에서 잘린 답 `finish_reason: length`는 제외) · `aura.cache = { hit: false, key, kind: "exact_match" }`.
4. 에이전트 호출은 시스템 프롬프트에 분 단위 현재 시각이 있어, 같은 질문도 같은 분 안에서만 hit한다([`agent-inject-contract.md`](agent-inject-contract.md) «현재 시각»).
5. Rate limit은 hit/miss 공통(API 남용 축; 공급자 비용 축과 분리).

---

## Store

| 환경 | SoR | TTL |
|------|-----|-----|
| Lab / CI | process-local `ResponseCache` (`src/cache.rs`) | **300s** (`DEFAULT_CACHE_TTL_SECS`) |
| Multi-replica (현행 계획) | **NATS JetStream KV**(§2.2) 또는 동등 | 동일 계약; Redis는 **cache only**(큐 대용 금지 · §1.1) |
| Multi-replica (`nopsy-cache` 소비 후) | Aura 클러스터 **Valkey** L2 (`nopsy-cache` feature `valkey`) | 동일 TTL. Nopsy Valkey와 공유하지 않음. NATS KV는 응답 캐시 SoR가 아님 |

Semantic cache는 비채택.

---

## 검증

```bash
bash deploy/scripts/check-llm-gateway-cache.sh
cargo test -p aura-llm-gateway
```
