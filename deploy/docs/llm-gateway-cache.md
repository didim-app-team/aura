# LLM Gateway response exact-match cache (M5 · §9.4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4 · §2.2.  
최소 경로: [`llm-gateway.md`](llm-gateway.md).  
내부: [`../../services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md).

**이 문서 범위:** 요청 해시 exact-match 캐시 · hit 시 공급자 미호출 · billing 재기록 없음 · 응답 `aura.cache` 표식.  
**Non-goals:** semantic/similarity cache · Redis를 큐/SoR로 사용 · 플랜/Admin UI · streaming SSE 본배선.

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
| Multi-replica (preferred) | **NATS JetStream KV**(§2.2) 또는 동등 | 동일 계약; Redis는 **cache only**(큐 대용 금지 · §1.1) |

Semantic cache는 비채택.

---

## 검증

```bash
bash deploy/scripts/check-llm-gateway-cache.sh
cargo test -p aura-llm-gateway
```
