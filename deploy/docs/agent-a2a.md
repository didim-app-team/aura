# 외부 A2A 에이전트 어댑터 (`agent_invoke` 경계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #18 · #21.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.5 «BYO Agent 표준 프로토콜 어댑터».  
내부: [`../../services/agent-invoke/DESIGN.md`](../../services/agent-invoke/DESIGN.md) · MCP 대칭: [`mcp-streamable-http.md`](mcp-streamable-http.md).

**이 문서 범위:** [A2A v1.0](https://a2a-protocol.org/latest/specification/) **JSON-RPC 클라이언트** — Aura 에이전트(루트 또는 서브에이전트)가 제3자 A2A 에이전트를 호출한다. HTTP는 `agent_invoke` Function 안에서만 연다.

**Non-goals (후속):** Aura 에이전트를 A2A 서버로 노출(Gateway inbound · Agent Card 발행) · Agent Card 디스커버리(`/.well-known/agent-card.json`) · 턴 간 `contextId` 연속성 · push notification · 인증 헤더(`secrets_ref` 로더 — MCP와 같은 후속) · gRPC / HTTP+JSON 바인딩 · v0.3 호환 · 라이브 네트워크 스모크(selftest는 fake transport만).

---

## 경계 (§1 #21)

| 구간 | 프로토콜 |
|------|----------|
| Aura 내부 (Gateway → `agent_invoke`, 서브에이전트) | NATS · 같은 Function (A2A 없음) |
| `agent_invoke` → 제3자 A2A 에이전트 | **A2A v1.0 JSON-RPC** (`SendStreamingMessage` / `SendMessage` / `CancelTask`) |
| Chat ↔ Gateway | AG-UI (변경 없음) |

원격 에이전트는 자기 LLM을 쓴다 — LLM Gateway를 거치지 않는다. 완료 정본은 그대로 `aura.events.agent.invoke.done` / `error`다.

---

## 등록 (`svc-control`)

| 필드 | 값 |
|------|-----|
| `kind` | `agent`만 (`a2a_agent_only`) |
| `entrypoint` | `aura:a2a` (플랫폼 표식 · 업로드 없음) |
| `runtime` | `nodejs` \| `python` (공유 Function) |
| `bundle_uri` / `checksum` | `platform://a2a/<name>@<version>` 마커 · activate는 마커만 확인 |
| `config.a2a_endpoint` | 필수 (`a2a_endpoint_required`) · JSON-RPC POST URL |

## resolve `cfg`

| 필드 | 의미 |
|------|------|
| `a2a_endpoint` | JSON-RPC URL (Agent Card `supportedInterfaces[].url` 중 `protocolBinding=JSONRPC`) |
| `a2a_streaming` | 기본 `true` → `SendStreamingMessage`(SSE) · `false` → `SendMessage` |
| `a2a_protocol_version` | 기본 `1.0` → `A2A-Version` 헤더 |

Egress는 MCP와 같이 NetworkPolicy/CNI에서 허용 호스트를 연다([`mcp-bundle-isolation.md`](mcp-bundle-isolation.md)). 어댑터는 `http(s)` 스킴만 받는다.

---

## 와이어

요청 (`Content-Type: application/json` · `A2A-Version: 1.0` · 스트리밍 시 `Accept: text/event-stream`):

```json
{
  "jsonrpc": "2.0",
  "id": "a2a-…",
  "method": "SendStreamingMessage",
  "params": {
    "message": { "messageId": "…", "role": "ROLE_USER", "parts": [{ "text": "<input.text>" }] }
  }
}
```

`contextId`는 보내지 않는다(클라이언트 생성 금지 권고 · 스펙 §3.4.1). 보내는 것은 `input.text`뿐이다 — recall 메모리·대화 이력·첨부는 제3자에게 넘기지 않는다. 응답 `result`=`StreamResponse`(`task` | `message` | `statusUpdate` | `artifactUpdate` 중 하나). SSE는 `data:` 줄마다 JSON-RPC 응답 1건.

## 이벤트 → Aura 매핑

| A2A | Aura |
|-----|------|
| `artifactUpdate.artifact.parts[].text` | `token` 프레임 (답 본문 누적) |
| `message.parts[].text` (agent) | `token` 프레임 |
| `task` / `statusUpdate` | `task_id` · `context_id` · `state` 기록 |
| `TASK_STATE_COMPLETED` | 턴 정상 종료 |
| `TASK_STATE_INPUT_REQUIRED` / `AUTH_REQUIRED` | 턴 정상 종료 · `status.message` 텍스트를 답으로 · `a2a.state` 기록 |
| `TASK_STATE_FAILED` / `REJECTED` | `a2a_task_failed` / `a2a_task_rejected` |
| `TASK_STATE_CANCELED` | `cancelled` |
| JSON-RPC `error` | `a2a_rpc_error` (`detail`=원격 메시지) |
| HTTP 비 2xx | `a2a_http_<status>` |

답 텍스트 = artifact 텍스트 누적 → 없으면 마지막 agent `message`/`status.message` 텍스트. 턴 결과 `{ text, mode: 'a2a', a2a: { task_id, context_id, state } }`.

**cancel:** `aura.control.<run_id>` `cancel`을 받으면 스트림을 끊고 `task_id`가 있으면 `CancelTask`(best-effort) 후 `cancelled`.

## 서브에이전트 (§1 #18)

`cfg.sub_agents[]`가 참조한 행의 `source.entrypoint`가 `aura:a2a`면 createAgent 대신 이 어댑터로 실행한다. 깊이 상한 2 · `agent_cycle` · `agent` 프레임 태깅은 그대로다. 입력은 툴 인자 `text`/`task`/`query` 한 줄이다.

---

## 코드

| 경로 | 역할 |
|------|------|
| [`services/agent-invoke/nodejs/a2a-client.js`](../../services/agent-invoke/nodejs/a2a-client.js) | 요청 빌드 · SSE/JSON 파싱 · `a2aRunTurn` |
| [`services/agent-invoke/python/a2a_client.py`](../../services/agent-invoke/python/a2a_client.py) | 패리티 · `a2a_run_turn` |
| [`services/control/admin-http.js`](../../services/control/admin-http.js) | `aura:a2a` 등록·activate 마커 |

## Commands

```bash
node services/agent-invoke/nodejs/a2a-client.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_a2a_client.py -q)
node services/control/admin-http.selftest.js
```
