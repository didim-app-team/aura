# LLM Gateway 테넌트 하드 $ budget (M5 · §9.4)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.4.  
최소 경로: [`llm-gateway.md`](llm-gateway.md).  
과금 집계: [`llm-gateway-fallback-billing.md`](llm-gateway-fallback-billing.md).  
내부: [`../../services/llm-gateway/DESIGN.md`](../../services/llm-gateway/DESIGN.md).

**이 문서 범위:** 테넌트 `max_budget` + `budget_duration` · 초과 시 공급자 미호출 · HTTP **402** `budget_exceeded` · usage/`cost_usd`와 **동일 SoR**(`BillingStore`).  
**Non-goals:** 플랜/Admin 한도 UI · PG/외부 invoice ledger · semantic cache · rate limit(429)과 축 혼동.

---

## 동작

1. ConfigMap `providers.json` 선택 키 `budget`: `{ max_budget, budget_duration, tenants?: { <id>: {…} } }`.
2. Duration = LiteLLM 스타일 `Ns|Nm|Nh|Nd` (예: `30d`, `1h`, `15m`).
3. 활성 창 = `[now - duration, now]` · spend = `BillingStore.cost_usd_since(tenant, from_ms)` (`UsageEntry.recorded_at_ms`).
4. Cache **miss** 이후 · provider 호출 **전**에 검사. spend ≥ `max_budget` → **402** `{ error: "budget_exceeded", cost_usd, max_budget, budget_duration }` · billing 미기록.
5. `budget` 키 없음 / 파싱 실패 → 하드 캡 없음(기존 동작).
6. Rate limit **429** `rate_limited` 축과 분리. Cache **hit**는 추가 비용 없음 → budget 검사 생략.
7. 검사는 호출 전에 하므로 마지막 호출만큼 넘을 수 있다. 호출 하나의 출력 비용은 기본 한도 4096토큰에서 최대 약 $0.12다(실제 쓴 토큰만 기록).

---

## SoR

| 환경 | 집계 |
|------|------|
| Lab / CI | process-local `BillingStore` + `TenantBudgetBook` (`src/budget.rs`) |
| Multi-replica | 동일 계약; 공유 ledger는 후속(외부 invoice Non-goal) |

---

## 검증

```bash
bash deploy/scripts/check-llm-gateway-budget.sh
cargo test -p aura-llm-gateway
```
