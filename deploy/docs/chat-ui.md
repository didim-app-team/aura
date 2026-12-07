# Chat UI (Aura Chat · Agent Builder + Gateway AG-UI)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #11 · #13 · §6.1.1 · §2 · §3.5 · §7.  
와이어: [`gateway-sse-ws.md`](gateway-sse-ws.md) · [`agent-invoke-mqt.md`](agent-invoke-mqt.md).  
내부: [`../../services/chat-ui/DESIGN.md`](../../services/chat-ui/DESIGN.md).  
Admin ops / secrets: [`admin-ui.md`](admin-ui.md).  
선행: [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md) — live pump PASS.

**참고 출처(문서만):** DidimAgentBuilder 소개서 v1.3 — **코드·UI·식별자에 `Didim*` 금지.**

**이 문서 범위:** Aura Chat SPA · **갤러리** · **CreateAgent 빌더**(테스트 채팅) · Gateway **AG-UI**(+A2UI) · nginx **bake** · Settings · `source_meta.ephemeral` publish.  
**Non-goals:** OpenAI façade · **Admin Chat** 탭 · 별도 `aura/chat-ui` Deployment · OIDC · `aura-llm-gateway` 변경 · **MCP/API Key·연결 테스트 UI**(→ admin-ui) · 부서 ACL · 스케줄 · ops 대시보드 · 세션 History UI · 첨부 · Suggestions · CopilotKit npm/Runtime.  
co-located bake ≠ Admin Chat 기능.

---

## 경계

| 항목 | 값 |
|------|-----|
| 소스 | [`services/chat-ui/`](../../services/chat-ui/) |
| 배포 | `aura/admin-ui` nginx bake (`/chat/`) |
| 실행 | Gateway (`/agent/` → `aura-gateway`) · **AG-UI** |
| GenUI | A2UI catalog (`Citation` 포함) · catalog 밖 거부 |
| 셸 | **Gallery** (검색+카드) · **CreateAgentModal** · **Chat** |
| 카탈로그 | `GET /v1/sources` (`kind=agent` · `status=active` · 기본 `ephemeral=false`) |
| 빌더 쓰기 | `POST /v1/sources`(`aura:createAgent` · `ephemeral=true`) → activate → 테스트 invoke → `POST …/publish`(`ephemeral=false`) |
| 시크릿 | chat-ui **비포함** · Admin 안내만 |
| 스택 | Tailwind 4 · zustand · zod · RHF · lucide · cva · `react-markdown` |

---

## ephemeral (배포 전 테스트)

| 규칙 | 값 |
|------|-----|
| 컬럼 | `source_meta.ephemeral BOOLEAN NOT NULL DEFAULT false` (mutable · status와 같이 UPDATE 허용) |
| 테스트 | INSERT `ephemeral=true` → activate → AG-UI (pending-invoke 없음) |
| 갤러리 | 기본 `ephemeral=false`만 |
| 저장(노출) | `POST /v1/sources/{id}/publish` → `ephemeral=false` (+ audit) · true 재전환 금지 |
| TTL | `created_at + 7d` 이고 `ephemeral=true` → CronJob **retire** |
| cfg 수정 | config 불변 → 새 version INSERT(`ephemeral=true`) + 이전 retire |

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
재연결: GET /events?after_seq=<n>  (SPA lastSeq)
A2UI: updateDataModel + @path · Button→a2ui.action · Citation
```

Stop = AG-UI cancel 업링크(+ Abort). Settings=`aura.chat.settings` localStorage.

채팅 UX = CopilotKit **패턴만** 참고(패키지 비도입): HITL 폼 · 툴 카드 · frontend tools · `after_seq`.

---

## Commands

```bash
bash deploy/scripts/check-chat-ui.sh
(cd services/chat-ui && npm test && npm run build)
bash deploy/scripts/build-admin-images.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh
bash deploy/scripts/smoke-admin-register-invoke.sh
bash deploy/scripts/smoke-lab-e2e.sh
```

Live Chat wire 게이트: [`lab-e2e-suite.md`](lab-e2e-suite.md) · [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md).
