# Lab E2E Suite (A–D · orbstack)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #9 · #13 · §3.5 · §6.3 · §7.  
일정: [ROADMAP.md](../../ROADMAP.md).  
슬라이스: invoke [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) · inject [`memory-inject-e2e.md`](memory-inject-e2e.md) · Chat [`chat-ui.md`](chat-ui.md) · Admin [`admin-ui.md`](admin-ui.md).

**이 문서 범위:** orbstack lab **크리티컬 패스** 통합 smoke(A 오케스트레이터)와 스테이지 B/C/D 성공 기준.  
**Non-goals:** Playwright/브라우저 · CI 워크플로 · OIDC · port-forward · GHCR 컷오버 · live 상용 provider · Function Rust canary.

---

## 전제

| 항목 | 값 |
|------|-----|
| 클러스터 | orbstack · ns `aura` |
| Ready | gateway · nats-rpc/task-bridge · control-admin · memory-capture/recall · admin-ui |
| DNS | in-cluster only (`*.aura.svc.cluster.local`) · **port-forward 금지** |
| Probe | ephemeral curl Pod |
| LLM | ollama lab (기존 Gateway invoke E2E와 동일) |

---

## 스테이지

| Stage | 슬라이스 | 스크립트 | 성공 기준 |
|-------|----------|----------|-----------|
| 0 | Ready | `smoke-lab-e2e.sh` | 대상 Deployment Ready |
| 1 | **D** register→sources→invoke | `smoke-admin-register-invoke.sh` | scaffold active · `/v1/sources` · nginx `/agent` 또는 Gateway **202** |
| 2 | **B** seed→recall→inject | `smoke-memory-inject-e2e.sh` | Pooler seed · recall items에 marker · SSE/`mem:` 증거 |
| 3 | invoke AG-UI | `smoke-gateway-agent-invoke.sh` | 202 · `TOOL_CALL_*`/`seq` · weather · `RUN_FINISHED` · 403/404 |
| 4 | **C** `after_seq` | `smoke-gateway-after-seq.sh` | 재구독 시 `seq <= K` 없음 · `seq > K` 존재 |

```text
D_register → B_inject → invoke_AGUI → C_after_seq
```

---

## 검증

```bash
# 정적(문서·스크립트·check) — 클러스터 불필요
SMOKE_LAB_E2E_STATIC=1 bash deploy/scripts/smoke-lab-e2e.sh
bash deploy/scripts/check-lab-e2e-suite.sh

# orbstack live (fail-fast)
bash deploy/scripts/smoke-lab-e2e.sh
```

개별 스테이지는 각 `smoke-*.sh`로 단독 실행 가능.

stage 1은 쓸 에이전트 버전이 이미 active면 등록하지 않는다. 새 클러스터에서는 `SCAFFOLD_VERSION=1`을 준다(스캐폴드를 그 버전으로 등록하고 모든 스테이지가 그 버전을 쓴다).
