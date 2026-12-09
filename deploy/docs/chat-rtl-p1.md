# Chat UI P1 RTL (회귀 게이트)

계약: [`chat-ui.md`](chat-ui.md) · ACL 필터: [`chat-identity-acl.md`](chat-identity-acl.md) · AG-UI: [`gateway-sse-ws.md`](gateway-sse-ws.md).  
구현: [`../../services/chat-ui/`](../../services/chat-ui/).

**이 문서 범위:** P0로 이미 배선된 **갤러리 필터 · CreateAgent dirty · HITL/`subscribeRun` 재연결**을 깨뜨리지 않기 위한 **회귀(RTL) 체크 계약**.  
**Non-goals:** 새 기능 · Playwright E2E · 스케줄/Suggestions · App 훅 분리(P2).

---

## 게이트

| 축 | 불변 |
|----|------|
| **갤러리 필터** | `all`/`public`/`group`/`mine`/`draft` · `filterAgents` · Gallery 칩 5종 · draft=`ephemeral` · all은 ephemeral 제외 |
| **CreateAgent dirty** | `createAgentFormFingerprint` 변경 → 새 ephemeral version(create+activate) · 동일 fingerprint면 재사용 · MCP=`listActiveMcpSources` |
| **재연결** | `visibilitychange`→`visible`이고 busy+`runId`+`lastSeq>0`이면 **`subscribeRun(runId, seq)`만** · 새 `run`/invoke 금지 · HITL=`hitlResume(activeRunId, …)` |

성공: 빈 갤러리(필터 결과 0) ≠ API 401/403 토스트([`chat-ui.md`](chat-ui.md) API 오류). dirty 없이 재테스트해도 version 고정. 탭 복귀 후 같은 `run_id`로 이어짐.

---

## Commands

```bash
bash deploy/scripts/check-chat-rtl.sh
(cd services/chat-ui && npx vitest run src/lib/acl-filters.test.ts src/lib/create-agent-form.test.ts src/lib/ag-ui-client.test.ts)
```
