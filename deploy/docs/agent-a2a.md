# 외부 A2A 에이전트 어댑터 (`agent_invoke` 경계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #18 · #21.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.5 «BYO Agent 표준 프로토콜 어댑터».  
내부: [`../../services/agent-invoke/DESIGN.md`](../../services/agent-invoke/DESIGN.md) · MCP 대칭: [`mcp-streamable-http.md`](mcp-streamable-http.md).

**이 문서 범위:** [A2A v1.0](https://a2a-protocol.org/latest/specification/) **JSON-RPC 클라이언트** — Aura 에이전트(루트 또는 서브에이전트)가 제3자 A2A 에이전트를 호출한다. HTTP는 `agent_invoke` Function 안에서만 연다.

**Non-goals (후속):** Aura 에이전트를 A2A 서버로 노출(Gateway inbound · Agent Card 발행) · push notification · gRPC / HTTP+JSON 바인딩 · v0.3 호환 · Overlay/HITL interrupt 연결 · 공식 A2A SDK.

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

Admin UI Bundles **agent** 프리셋에 `aura:a2a`가 있다. zip/Garage 없음 · Config에 `a2a_endpoint` 시드. Agent Card URL을 주면 `/.well-known/agent-card.json`에서 `protocolBinding=JSONRPC` URL을 읽어 `a2a_endpoint`를 채우거나 검증한다. 디스커버리 실패 시 **수동 `a2a_endpoint`를 유지**한다.

## resolve `cfg`

| 필드 | 의미 |
|------|------|
| `a2a_endpoint` | JSON-RPC URL (Agent Card `supportedInterfaces[].url` 중 `protocolBinding=JSONRPC`) |
| `a2a_card_url` | (선택) Agent Card URL 또는 origin. 없으면 `a2a_endpoint` origin의 `/.well-known/agent-card.json`을 best-effort로 읽는다 |
| `a2a_streaming` | 기본 `true` → `SendStreamingMessage`(SSE) · `false` → `SendMessage` |
| `a2a_protocol_version` | 기본 `1.0` → `A2A-Version` 헤더 |
| `a2a_secrets_ref` | (선택) `k8s:secret/<name>` 참조만. 평문 토큰 금지 |

외부 `a2a_endpoint`의 주소는 Admin에서 등록할 때 자동으로 허용된다. Agent Card가 다른 호스트를 가리키면 직접 추가한다([`egress-registration.md`](egress-registration.md)). 어댑터는 `http(s)` 스킴만 받는다.

인증 헤더는 **시크릿 로더만** 붙인다: `cfg.a2a_secrets_ref` → resolve `secret_refs.token|authorization|a2a` → resolve `secrets_ref`. `secrets-resolver`가 `k8s:secret/<name>`을 materialize하고 `Authorization: Bearer …`를 요청에 넣는다. cfg에 `token`/`authorization`/`api_key` 등 평문이 있으면 `a2a_secrets_plaintext_forbidden`. Authorization 값은 로그하지 않는다.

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

첫 턴은 `contextId`를 **만들지 않는다**(스펙 §3.4.1 · 서버 발급). 같은 Chat `session_id`의 다음 턴은 이전 응답의 서버 `contextId`를 그대로 보낸다. 이전 상태가 `TASK_STATE_INPUT_REQUIRED`(또는 `AUTH_REQUIRED`)이면 **같은 `taskId`+`contextId`**로 재개한다(스펙 §3.4.3). 완료(`COMPLETED`) 뒤에는 `contextId`만 보내고 새 task를 연다. 연속성 저장은 `agent_checkpoints` `kind=final`의 `state.a2a`(session + `principal_id` 스코프). `created_at`이 14일이 지난 행은 아직 남아 있어도 쓰지 않는다. 결과가 없으면 이전 `contextId`와 입력 대기 `taskId` 없이 첫 턴처럼 시작하고 오류가 나지 않는다. 행이 모두 지워진 run의 `task.resume`도 오류 없이 동작한다. Chat `input.a2a`는 연속성 SoR가 아니며 원격 `contextId`/`taskId`로 쓰지 않는다. Function은 Secret `aura-agent-pg`의 Pooler DSN으로 체크포인트를 읽고 쓴다. Chat HITL interrupt 연결은 이번 범위 밖이다.

보내는 본문은 `input.text`뿐이다 — recall 메모리·대화 이력·첨부는 제3자에게 넘기지 않는다. 응답 `result`=`StreamResponse`(`task` | `message` | `statusUpdate` | `artifactUpdate` 중 하나). SSE는 `data:` 줄마다 JSON-RPC 응답 1건.

## 이벤트 → Aura 매핑

| A2A | Aura |
|-----|------|
| `artifactUpdate.artifact.parts[].text` | `token` 프레임 (답 본문 누적) |
| `message.parts[].text` (agent) | `token` 프레임 |
| `task` / `statusUpdate` | `task_id` · `context_id` · `state` 기록 |
| `TASK_STATE_COMPLETED` | 턴 정상 종료 |
| `TASK_STATE_INPUT_REQUIRED` / `AUTH_REQUIRED` | 턴 정상 종료 · `status.message` 텍스트를 답으로 · `a2a.state` 기록 · 다음 턴 재개 |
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
| [`services/agent-invoke/nodejs/a2a-client.js`](../../services/agent-invoke/nodejs/a2a-client.js) | 요청 빌드 · Agent Card · SSE/JSON 파싱 · `a2aRunTurn` |
| [`services/agent-invoke/python/a2a_client.py`](../../services/agent-invoke/python/a2a_client.py) | 패리티 · `a2a_run_turn` |
| [`services/control/admin-http.js`](../../services/control/admin-http.js) | `aura:a2a` 등록·activate 마커 |
| [`services/admin-ui/src/lib/entrypoint-presets.ts`](../../services/admin-ui/src/lib/entrypoint-presets.ts) | Bundles `aura:a2a` 프리셋 |
| [`deploy/scripts/smoke-a2a-live.sh`](../scripts/smoke-a2a-live.sh) | lab/로컬 라이브 HTTP 스모크 (Agent Card · contextId · INPUT_REQUIRED · Authorization) |

## Commands

```bash
node services/agent-invoke/nodejs/a2a-client.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_a2a_client.py -q)
node services/control/admin-http.selftest.js
bash deploy/scripts/smoke-a2a-live.sh
```
