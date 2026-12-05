# Chat UI (대화형 SPA · Gateway AG-UI)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #11 · #13 · §2 · §3.5 · §7.  
와이어: [`gateway-sse-ws.md`](gateway-sse-ws.md) · [`agent-invoke-mqt.md`](agent-invoke-mqt.md).  
내부: [`../../services/chat-ui/DESIGN.md`](../../services/chat-ui/DESIGN.md).  
Admin ops: [`admin-ui.md`](admin-ui.md) (Chat **기능/탭 비범위**).  
선행: [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) — live pump PASS.

**이 문서 범위:** Chat SPA · Gateway **AG-UI**(+A2UI catalog) · agent/version picker · nginx **bake**/co-located · Settings.  
**Non-goals:** OpenAI façade · **Admin Chat** 탭 · 별도 `aura/chat-ui` Deployment · OIDC · `aura-llm-gateway` 변경 · source 쓰기.  
co-located bake ≠ Admin Chat 기능.

---

## 경계

| 항목 | 값 |
|------|-----|
| 소스 | [`services/chat-ui/`](../../services/chat-ui/) |
| 배포 | `aura/admin-ui` nginx bake (`/chat/`) |
| 실행 | Gateway (`/agent/` → `aura-gateway`) · **AG-UI** |
| GenUI | A2UI catalog renderer · catalog 밖 거부 |
| 픽커 | **agent/version** (active sources only) |
| 카탈로그 | `GET /v1/sources` (`kind=agent` · `status=active`) |
| 스택 | Tailwind 4 · zustand · zod · RHF · lucide · cva · `react-markdown` |

---

## nginx path

| Path | 대상 |
|------|------|
| `/` | admin-ui ops SPA |
| `/chat/` | chat-ui SPA (`base: '/chat/'`) |
| `/v1/` | `aura-control-admin` |
| `/agent/` | `aura-gateway` (`proxy_buffering off` · SSE/WS) |
| `/healthz` | nginx 200 |

---

## Wire (브라우저)

```text
POST /agent/v1/agent/invoke
  → 202 { run_id, protocol: "ag-ui", ... }

WS /agent/v1/runs/:run_id/ws   (권장 · 양방향 AG-UI)
  또는 SSE /events + POST /control

하향: RUN_STARTED | TEXT_MESSAGE_* | TOOL_CALL_* | CUSTOM(a2ui|hitl) | RUN_FINISHED|RUN_ERROR (+seq)
상향: cancel | hitl.resume | tool_result | a2ui.action
재연결: GET /events?after_seq=<n>
A2UI: updateDataModel + @path 바인딩 · Button→a2ui.action
```

Stop = AG-UI cancel 업링크(+ Abort). lab registry sticky 유의.

Settings(tenant/principal/admin bearer)는 브라우저 `localStorage` 키 `aura.chat.settings`에만 둔다(서버 저장 없음).

---

## Commands

```bash
bash deploy/scripts/check-chat-ui.sh
(cd services/chat-ui && npm test && npm run build)
bash deploy/scripts/build-admin-images.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh
# ops 등록→sources→/agent invoke (브라우저 없음)
bash deploy/scripts/smoke-admin-register-invoke.sh
# lab 스위트
bash deploy/scripts/smoke-lab-e2e.sh
```

Live Chat wire 게이트: [`lab-e2e-suite.md`](lab-e2e-suite.md) · [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md).
