# Chat UI (대화형 SPA · Gateway 네이티브)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #11 · #13 · §2 · §3.5 · §7.  
와이어: [`gateway-sse-ws.md`](gateway-sse-ws.md) · [`agent-invoke-mqt.md`](agent-invoke-mqt.md).  
내부: [`../../services/chat-ui/DESIGN.md`](../../services/chat-ui/DESIGN.md).  
Admin ops: [`admin-ui.md`](admin-ui.md) (Chat **기능/탭 비범위**).  
선행: [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) — live SSE pump PASS.

**이 문서 범위:** 테넌트 대화형 Chat SPA · Gateway `invoke`+SSE · agent/version 선택 · admin-ui nginx path 합류 · prod 셸(Settings+localStorage).  
**Non-goals:** OpenAI `chat/completions` in façade · Admin UI Chat 탭 · 별도 `aura/chat-ui` Deployment · OIDC · Gateway cancel RPC · `aura-llm-gateway` 변경 · source 쓰기(activate/retire) · assistant-ui(후속).

---

## 경계

| 항목 | 값 |
|------|-----|
| 소스 | [`services/chat-ui/`](../../services/chat-ui/) (Admin UI와 **별 패키지**) |
| 배포 | **같은** `aura/admin-ui` nginx 이미지에 bake — **co-located static ≠ Admin Chat feature** |
| 실행 | Gateway만 (`/agent/` → `aura-gateway`) |
| 카탈로그 | `GET /v1/sources` 읽기 전용 (`kind=agent` · `status=active`) |
| 스택 | admin-ui와 동일 계열 (Tailwind 4 · zustand · zod · RHF · lucide · cva) + chat 전용 `react-markdown` |
| out LLM | 무관 (`aura-llm-gateway`는 Function egress) |

---

## nginx path

| Path | 대상 |
|------|------|
| `/` | admin-ui ops SPA |
| `/chat/` | chat-ui SPA (`base: '/chat/'`) |
| `/v1/` | `aura-control-admin` (agent 목록 조회) |
| `/agent/` | `aura-gateway` (`proxy_buffering off` · SSE) |
| `/healthz` | nginx 200 |

---

## Agent 선택 · Settings

Gateway invoke에 **`agent` + `version` 필수**.

1. 메인 헤더: active agent 픽커 · New chat · Settings
2. `GET /v1/sources` → `kind=agent` · `status=active`만; **비어 있거나 실패 시 None** (가짜 lab 폴백 없음 · Send 비활성)
3. Tenant · Principal · Admin bearer는 **Settings 드로어만** · `localStorage` 키 `aura.chat.settings`
4. agent 변경·New chat → 새 `session_id` (New chat은 스레드 클리어)

---

## Wire (브라우저)

```text
POST /agent/v1/agent/invoke
  Headers: X-Aura-Tenant-Id · X-Aura-Principal-Id
  Body: { agent, version, input: { text }, session_id, stream: true }
→ 202 { run_id }

GET /agent/v1/runs/:run_id/events
→ SSE data: { type: token|tool.started|tool.finished|run.completed|error, ... }
```

lab: Gateway replicas=1(또는 sticky) — 프로세스 로컬 `run_id` registry.  
Stop = 클라이언트 `AbortController`만 (서버 cancel 후속).  
비보안 HTTP(`*.svc.cluster.local`)에서도 동작 — `crypto.randomUUID` 대신 `newId()` 폴백.

---

## 선행 게이트 (SSE)

Chat UI live 검증 전:

```bash
bash deploy/scripts/smoke-gateway-agent-invoke.sh
# stream_pump_deferred_to_canary → FAIL (live SSE 필수)
```

---

## Commands

```bash
bash deploy/scripts/check-chat-ui.sh
(cd services/chat-ui && npm test && npm run build)
bash deploy/scripts/build-admin-images.sh   # bakes /chat/ into aura/admin-ui
bash deploy/scripts/smoke-gateway-agent-invoke.sh
```
