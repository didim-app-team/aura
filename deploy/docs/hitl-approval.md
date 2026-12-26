# 도구 실행 승인 (HITL) · 거버넌스

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · #13 · #22 · §3.4 · §3.5 · §6.1.1 · §9.8.  
일정: [ROADMAP.md](../../ROADMAP.md) «HITL 거버넌스».  
내부: [`agent-invoke`](../../services/agent-invoke/DESIGN.md) · [`mcp-invoke`](../../services/mcp-invoke/DESIGN.md) · [`gateway`](../../services/gateway/DESIGN.md) · [`control`](../../services/control/DESIGN.md).  
와이어: [`gateway-sse-ws.md`](gateway-sse-ws.md) · 화면: [`chat-ui.md`](chat-ui.md) · [`admin-acl-crud.md`](admin-acl-crud.md).

**이 문서 범위:** 에이전트가 MCP 도구를 실행하기 전에 사람의 승인을 받는 지점을 **플랫폼이 강제**하는 방법 — 정책 모델, 실행 게이트, 승인 증명, 감사, 추론 투명성.

**Non-goals:** 도구 결과의 사후 롤백 · 프롬프트 수준 가드레일(입력·출력 필터) · LLM 호출 자체의 승인 · 제3자 A2A 에이전트 내부 도구(원격 책임 · 2단계에서 `INPUT_REQUIRED`만 연결).

---

> **상태:** 1단계 구현됨(기본 `off`) · 랩은 `on`(2026-12-24). 새 환경에서 켤 때의 선행 조건은 §8.

## 1. 문제 (구현 전 기준)

기존 HITL 배관(`CUSTOM hitl.request` → Chat `HitlForm` → `hitl.resume` → `RunControl.waitHitl`)은 있었지만 **어떤 도구 호출에 승인이 필요한지 정하는 주체가 없다.** 핸들러는 `waitHitl`을 호출하지 않으므로 승인은 번들 작성자의 자발적 구현에 달려 있다. 또한:

- 대기 상태가 Function 메모리에만 있다. `aura-agent-invoke`의 `functionTimeout`=120s가 턴 전체 상한이다.
- 누가 무엇을 승인·거부했는지 감사 기록이 없다. `control_audit`은 관리 작업만 남는다.
- 번들은 Egress로 NATS에 닿으므로 `ctx.mcpTool`을 거치지 않고 `aura.rpc.mcp.tool`을 직접 발행할 수 있다. 에이전트 쪽 게이트만으로는 우회 가능하다.

참고 기준: [OWASP AI Agent Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html)(결정과 실행 분리 · 승인을 정확한 동작에 결속 · 단기 증명 · fail-closed) · [OWASP AISVS C9.2](https://github.com/OWASP/AISVS/blob/main/1.0/research/chapters/C09-Orchestration-and-Agents/C09-02-High-Impact-Action-Approval.md)(위험 4등급) · [AG-UI Interrupts](https://docs.ag-ui.com/concepts/interrupts)(interrupt·resume 생명주기).

---

## 2. 원칙

1. **정책은 에이전트 밖에서 정하고, 플랫폼이 강제한다.** 번들 코드는 승인을 끄거나 스스로 승인할 수 없다.
2. **승인은 정확한 동작에 결속한다.** 승인 증명에는 run · 도구 호출 · 서버 버전 · 도구 · **인자 해시** · 결정자 · 만료가 들어간다. 인자가 바뀌면 증명은 무효다.
3. **결정의 증인은 Gateway다.** 사람의 결정을 직접 받는 유일한 컴포넌트가 서명한다. `agent_invoke`·`mcp_invoke`는 서명 키를 갖지 않는다(번들이 같은 프로세스에서 실행되므로).
4. **실행 직전에 한 번 더 검증한다.** `agent_invoke` 게이트(1차)와 `mcp_invoke` 증명 검증(2차)을 모두 둔다.
5. **정책 조회 실패는 차단이다(fail-closed).** 단, **미등록 도구의 기본값은 `auto`**다 — 정책이 "없음"과 "조회 실패"를 구분한다.
6. **사람이 본 것 = 실행되는 것.** Gateway는 화면에 보낸 인자로 해시를 직접 계산하고, `mcp_invoke`는 실제 인자로 다시 계산해 대조한다.

---

## 3. 정책 모델

### 3.1 등급과 모드

| `risk` | 예 | 권장 모드 |
|--------|-----|-----------|
| `low` | 조회·검색 | `auto` |
| `medium` | 쓰기·외부 API 호출 | 테넌트 판단 |
| `high` | 외부 발송(메일·메시지)·결제 준비 | `required` |
| `critical` | 삭제·권한 변경·결제 실행 | `required` (2단계: 본인 승인 금지) |

| `mode` | 동작 |
|--------|------|
| `auto` | 승인 없이 실행 |
| `required` | 실행 전 사람 승인 필수 |
| `deny` | LLM 도구 목록에서 제거 + 호출 거부 |

`risk`는 화면 표시·감사·2단계 승인자 규칙에 쓰고, **실행 여부는 `mode`만으로 정한다.**

### 3.2 정책 출처와 우선순위

| 출처 | 쓰기 | 위치 | 성격 |
|------|------|------|------|
| 플랫폼 정책 | 플랫폼 운영자 | `control_tool_policies` (platform 테넌트) | 권위 · 전 테넌트 하한 |
| 테넌트 정책 | 테넌트 관리자(Admin) | `control_tool_policies` (호출 테넌트) | 권위 |
| 에이전트 조임 | 에이전트 소유자(Chat 빌더·Admin) | `cfg.tools[].approval_required` | **조이기만** |
| MCP `annotations` | MCP 작성자 | `tools/list` 응답 | **표시용 힌트만** — 실행 판단에 쓰지 않음 |
| 기본값 | — | — | `auto` |

**유효 모드 = 가장 엄격한 값** (`deny` > `required` > `auto`) — 플랫폼 · 테넌트 · 에이전트 조임 · 기본값 중에서.

같은 테넌트 안에서는 `(server, version, tool)` 정확 일치 행이 `version IS NULL`(전 버전) 행보다, 도구 정확 일치가 `tool='*'`(서버 전체)보다 우선한다. 새 MCP 버전은 `version IS NULL` 행을 그대로 상속하므로 **버전 교체로 정책이 조용히 풀리지 않는다**(§1 #19와 정합: 버전 고정은 코드 재현성, 정책은 버전 무관 기본).

`annotations`(`readOnlyHint`·`destructiveHint`)를 기본값에 반영하지 않는 이유: 비신뢰 번들이 스스로 선언한 값이고, 결정이 "미등록 = `auto`"이기 때문이다. Admin 정책 화면이 힌트를 보여 주어 관리자가 등록할 도구를 고르게 한다.

### 3.3 DDL (`deploy/sql/control_tool_policies.sql` · ensure · FORCE RLS)

```sql
CREATE TABLE IF NOT EXISTS control_tool_policies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  server      TEXT NOT NULL,              -- MCP 번들 name
  version     TEXT,                       -- NULL = 전 버전
  tool        TEXT NOT NULL,              -- '*' = 서버 전체
  mode        TEXT NOT NULL,
  risk        TEXT NOT NULL DEFAULT 'medium',
  timeout_s   INTEGER NOT NULL DEFAULT 60,
  approver    TEXT NOT NULL DEFAULT 'self',  -- 1단계 'self'만
  reason      TEXT,
  updated_by  TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_tool_policy_mode CHECK (mode IN ('auto','required','deny')),
  CONSTRAINT chk_tool_policy_risk CHECK (risk IN ('low','medium','high','critical')),
  CONSTRAINT chk_tool_policy_approver CHECK (approver IN ('self')),
  CONSTRAINT chk_tool_policy_timeout CHECK (timeout_s BETWEEN 10 AND 600)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_control_tool_policies
  ON control_tool_policies (tenant_id, server, COALESCE(version, ''), tool);
```

쓰기는 `svc-control`만(§1 #6). 변경은 `control_audit`(`action=tool_policy.put|delete`)에 남긴다.

### 3.4 resolve 응답

`kind=mcp` resolve(`control.resolve.done`)에 `tool_policies`를 추가한다. 호출 테넌트 TX ∪ platform TX에서 §3.2 규칙으로 합성한 **도구별 유효 정책**이다(에이전트 조임은 제외 — `agent_invoke`가 합친다).

```json
"tool_policies": {
  "status": "ok",
  "default": { "mode": "auto" },
  "tools": {
    "send_email": { "mode": "required", "risk": "high", "timeout_s": 60, "approver": "self" },
    "*":          { "mode": "auto" }
  }
}
```

조회 실패 시 `status: "unavailable"` — 소비자는 그 서버의 모든 도구를 **거부**한다(`approval_policy_unavailable`).

### 3.5 에이전트 조임 (`cfg.tools[]`)

```json
{ "server": "gmail", "version": "3", "approval_required": ["send_email"] }
{ "server": "notion", "version": "2", "approval_required": "*" }
```

`approval_required`는 `auto`를 `required`로만 올린다. `deny`·`required`를 낮추는 키는 없다. 에이전트 version의 `config` 불변 규칙(§6.1.1)을 그대로 따른다.

### 3.6 관리 API · 화면

| 동작 | Method · Path | 누가 |
|------|---------------|------|
| 목록 | `GET /v1/tool-policies?server=` | Admin Bearer |
| upsert | `PUT /v1/tool-policies` body `{server, version?, tool, mode, risk, timeout_s?, reason?}` | Admin Bearer |
| 삭제 | `DELETE /v1/tool-policies/:id` + `reason` | Admin Bearer |
| 유효 모드 | `GET /v1/tool-policies/effective?server=&version=` (모드만) | Admin · Chat 유저 |
| 도구 목록 | `GET /v1/mcp-tools?server=&version=` (`tools/list` 중계 + `annotations` 힌트) | Admin · Chat 유저 |

- platform 행은 platform 테넌트 Admin만 쓴다. 테넌트 Admin은 platform 행을 **읽기만** 한다(자기 정책이 더 엄격할 때만 효과).
- **Admin UI «Tool policies»**: MCP 서버 선택 → `tools/list` 결과(+ `annotations` 힌트 배지) 옆에서 도구별 모드·등급 지정 · 유효 모드 미리보기(platform ∪ 테넌트).
- **Chat 빌더**: MCP 도구 목록에 유효 모드 배지(승인 필요·차단) 표시 + 도구별 «실행 전 승인» 토글 → `approval_required`(조임만 · 테넌트 정책으로 `required`/`deny`인 항목은 토글 잠금).
- Chat은 정책 테이블을 쓰지 않는다(셀프서비스 범위 밖).

---

## 4. 실행 흐름 (1단계: in-process 대기)

```mermaid
sequenceDiagram
  participant U as Chat
  participant GW as Gateway
  participant AI as agent_invoke
  participant RR as rpc-bridge
  participant MI as mcp_invoke
  participant EV as AURA_EVENTS
  participant CA as control-admin

  AI->>RR: resolve kind=mcp (tool_policies)
  Note over AI: LLM이 도구 호출 제안
  AI->>GW: TOOL_CALL_START/ARGS/END
  AI->>AI: gate: 유효 모드 = required
  AI->>GW: CUSTOM hitl.request (interrupt)
  AI->>EV: aura.events.agent.hitl.requested
  GW->>U: SSE
  U->>GW: POST control hitl.resume (approve | edit | reject)
  GW->>GW: 인가 · 인자 해시 재계산 · Ed25519 서명
  GW->>EV: aura.events.agent.hitl.decided
  GW->>AI: aura.control.<run_id> hitl.resume (+approval)
  AI->>RR: aura.rpc.mcp.tool (+approval)
  RR->>MI: invoke
  MI->>MI: 서명 · 해시 · 만료 · 결속 검증
  MI-->>AI: result
  AI->>GW: TOOL_CALL_RESULT
  EV->>CA: durable aura_control_hitl_audit
  CA->>CA: control_audit INSERT
```

### 4.1 게이트 위치

모든 MCP 호출은 핸들러의 `bindMcp`(`services/agent-invoke/nodejs/handler.js` · Python 대칭)를 지난다. 이미 여기서 `principal`을 덮어쓰고 서버별 resolve로 `runtime`을 붙인다. 게이트는 같은 resolve 응답의 `tool_policies`를 써서 **추가 RPC 없이** 판정한다. 서브에이전트는 부모의 `bindMcp`·`runControl`을 그대로 받으므로 같은 게이트를 지난다.

- `action=list` 확장 시 `deny` 도구는 LLM 도구 목록에서 뺀다.
- `action=call`에서 유효 모드가 `required`면 §4.2, `deny`면 `TOOL_CALL_RESULT error=tool_denied_by_policy`.
- 레거시 범용 `mcp_tool`(cfg.tools 없음)도 같은 게이트를 지난다(`input.tool`로 도구 이름 확정 후 판정).

### 4.2 interrupt 발행

`hitl.request` value는 AG-UI `Interrupt` 필드와 같은 이름을 쓴다(2단계 이행 시 변환 없음).

```json
{
  "type": "CUSTOM",
  "name": "hitl.request",
  "value": {
    "id": "<uuidv7>",
    "interrupt_id": "<같은 값 · 하위호환>",
    "reason": "tool_call",
    "toolCallId": "call-…",
    "message": "gmail.send_email 실행을 승인하시겠습니까?",
    "expiresAt": "2026-12-21T05:01:00Z",
    "responseSchema": { "...": "결정 payload 스키마 (§4.3)" },
    "metadata": {
      "server": "gmail", "version": "3", "tool": "send_email",
      "risk": "high", "agent": "mail-assistant",
      "args": { "to": "…", "subject": "…" },
      "editable": true
    }
  }
}
```

- `metadata.args`는 원문 인자다(실행 주체 = 화면을 보는 run 소유자). 직렬화 크기가 **64KB를 넘으면 interrupt를 내지 않고 `approval_args_too_large`로 거부**한다(1단계 · `content_ref`는 후속).
- 같은 시점에 `aura.events.agent.hitl.requested`를 발행한다. 이벤트에는 **인자 원문 대신 `args_sha256`만** 싣는다(§9.3 이벤트 최소화).
- 체크포인트 `kind='interrupt'` 행을 남긴다(state=interrupt 메타 · 인자 해시만). 1단계에서는 감사·관측용이고 재개에는 쓰지 않는다.

### 4.3 결정 (업링크)

```json
{ "type": "hitl.resume", "interrupt_id": "…",
  "payload": { "decision": "approve" | "reject" | "edit", "args": { }, "comment": "…" } }
```

Gateway 처리 순서:

1. **인가** — run 소유 principal만(기존 규칙). 1단계 `approver=self`.
2. **대기 중 interrupt 확인** — Gateway는 스트림 pass-through 중 `hitl.request`를 보면 per-run 상태에 `{id, toolCallId, server, version, tool, args_sha256, expiresAt}`을 기록한다. 없거나 만료면 `409 interrupt_not_pending`. 이 상태는 run 소유 레지스트리(`RunRegistry`)와 같은 replica 로컬 범위다 — 현행 업링크 인가와 같은 전제이며, 멀티 replica 공유는 Fair Queue JetStream KV 이관 때 함께 옮긴다.
3. **해시 계산** — `args_sha256 = SHA-256(JCS(args))`([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)). `approve`는 기록된 인자, `edit`는 `payload.args`로 계산한다. 에이전트가 보낸 해시를 믿지 않고 Gateway가 화면에 보낸 인자로 직접 계산한다. 배정밀도 실수로 옮기면 값이 바뀌는 정수(예: 2^53+1)는 언어마다 다르게 읽히므로 **거부**한다.
4. **서명** — `approve`·`edit`이면 §5 승인 증명을 발급해 업링크에 `approval`로 붙인다.
5. **감사 이벤트** — `aura.events.agent.hitl.decided` 발행(결정 · 결정자 · 해시 · comment 길이만).
6. **전달** — `aura.control.<run_id>`로 `hitl.resume` + `approval`.

`agent_invoke` 처리:

| 결과 | 동작 |
|------|------|
| `approve` | 원래 인자 + `approval`로 `aura.rpc.mcp.tool` |
| `edit` | `payload.args`를 도구 입력 스키마로 검증 → 통과 시 그 인자 + `approval`, 도구 결과에 `edited_by_human`(실제 실행한 인자)을 붙여 LLM에 알림 · 스키마를 모르는 도구는 `editable=false` · 실패 시 `TOOL_CALL_RESULT error=approval_args_invalid` |
| `reject` | 실행 안 함 · `TOOL_CALL_RESULT error=rejected_by_human` (+comment) → LLM이 대화를 이어감 |
| 타임아웃 | 실행 안 함 · `error=hitl_timeout` · `aura.events.agent.hitl.expired` |
| cancel | 기존 cancel 경로(`RUN_ERROR cancelled`) · `hitl.expired`(reason=cancelled) |

거부·타임아웃은 **런 오류가 아니라 도구 결과**다 — 에이전트가 사용자에게 대안을 제시할 수 있어야 한다. 모델에는 고장(`TOOL CALL FAILED`)이 아니라 `TOOL CALL NOT RUN`으로 알린다: 승인되지 않아 실행하지 않았고 바뀐 것이 없음 · 그 이유부터 말함 · 기억으로 답하거나 지어내지 않음 · comment가 있으면 따름(Node `notApproved` = Python `_not_approved` · 공용 케이스 `services/agent-invoke/testdata/not_approved.json`).

**문구 실측**(2026-12-24 · gemma-4-12b · 검색·일정·메일 × 지시문 2종): 고장으로 알릴 때 타임아웃을 "오류"라고 답함 22/24, 거부된 검색에 지어낸 답 6/8. 현재 문구는 "오류" 0, 지어낸 답 0(거부·comment·타임아웃 각 42회, 그중 검색 14회). "사용자의 선택"만 강조하고 답을 시작하는 방법을 적지 않은 문구는 지어낸 답이 줄지 않았다.

### 4.3.1 Chat 승인 카드

기존 `HitlForm`(`MessageThread.tsx`)을 확장한다.

| 요소 | 내용 |
|------|------|
| 머리 | `server@version` · 도구 이름 · `risk` 배지 · 실행 에이전트(`metadata.agent`) |
| 본문 | `message` · 인자 JSON(읽기 전용 · `editable`이면 편집 모드) |
| 타이머 | `expiresAt` 카운트다운 · 0이 되면 «마감 시간 지남»만 표시하고 버튼은 잠그지 않는다(사용자 시계가 틀릴 수 있음 · 늦었는지는 Gateway가 409로 판정) |
| 버튼 | 승인 · 편집 후 승인 · 거부(사유 선택 입력) |
| 결과 | `CUSTOM hitl.resolved`(`interrupt_id`·`toolCallId`·`server`·`tool`·`decision`=`approved`\|`edited`\|`rejected`\|`expired`·`args_sha256`)를 받으면 도구·결정·해시 앞 8자 한 줄로 접힘 |
| 재연결 | `after_seq` replay로 카드 복원 · `409 interrupt_not_pending`이면 «이미 처리됨/만료» 표시 |
| 기록 | Chat History `parts`에 `hitl` 조각(결정·도구·해시 앞 8자) — 인자 원문은 기존 tool-call 조각 규칙(최대 길이)만 따름 |

### 4.4 대기 시간 제약 (1단계)

- 턴 전체가 `functionTimeout`(현재 120s) 안에 끝나야 한다. 정책 `timeout_s` 기본 **60s**, 실효 대기 = `min(timeout_s, 남은 Function 시간 − 15s)`. 5초도 남지 않으면 묻지 않고 `hitl_timeout`.
- 대기 중에도 Gateway Fair Queue inflight 슬롯을 점유한다. 테넌트 동시 실행 상한 산정 시 고려한다.
- 더 긴 승인(결재·타인 승인)은 2단계 interrupt·resume에서만 지원한다.

### 4.5 비대화형 실행

`stream=false`(배치·API) 턴에서 `required` 도구는 interrupt를 내지 않고 `approval_required_noninteractive`로 거부한다.

**평가 예외:** Admin Evaluations Job이 쓰는 평가 principal **`aura-eval`** 의 턴은 `required`를 사람 승인 없이 통과한다. `deny`는 그대로 거부한다. 에이전트는 대화형과 같이 `hitl.request`를 내고, Gateway가 그 런을 자동 승인해 증명을 발급하며 `mcp_invoke` 2차 검증을 통과시킨다. Job은 `stream=true`로 invoke한다.

HMAC 토큰의 `principal_id=aura-eval`만으로는 평가 권한을 주지 않는다. Gateway는 요청 헤더 `X-Aura-Eval-Job-Token`을 Kubernetes TokenReview로 검증하고, audience `aura-gateway` · 사용자 `system:serviceaccount:aura:aura-eval-job`일 때만 평가 런으로 본다. 검증에 실패하면 invoke·SSE·WS·control을 401로 거절한다. `aura-eval`은 로그인 계정으로 등록하지 않는다.

---

## 5. 승인 증명 (approval token)

Gateway가 발급하고 `mcp_invoke`가 검증한다. **Ed25519 서명** — Gateway만 비밀키(`aura-hitl-signing` Secret), `mcp_invoke`는 공개키(ConfigMap)만 갖는다. 대칭키(HMAC)를 쓰지 않는 이유: 테넌트 번들이 `mcp_invoke` 프로세스 안에서 실행되므로 검증 키가 노출되면 위조가 가능해진다.

| 클레임 | 의미 |
|--------|------|
| `v` | `1` |
| `kid` | 키 식별자 (로테이션) |
| `tid` / `run_id` / `interrupt_id` / `tool_call_id` | 결속 대상 |
| `server` / `version` / `tool` | 결속 대상 |
| `args_sha256` | JCS 해시 (§4.3) |
| `decision` | `approve` \| `edit` |
| `decided_by` | 결정 principal |
| `iat` / `exp` | `exp − iat ≤ 120s` |
| `jti` | 1회성 식별자 |

`mcp_invoke` 검증(`aura.rpc.mcp.tool` · async 공통): 자신의 resolve 결과에서 그 도구의 유효 모드가 `required`이면 — 서명·`kid` · `exp` · `tid`/`server`/`version`/`tool` 일치 · **실제 인자의 JCS 해시 = `args_sha256`** · `jti` 미사용 — 중 하나라도 실패 시 `approval_required` / `approval_invalid`로 거부한다. `deny`는 증명과 무관하게 거부한다.

**형식:** `base64url(JSON 클레임) "." base64url(앞부분 ASCII에 대한 Ed25519 서명)`. `kid`는 설정값이 아니라 공개키(원시 32바이트) SHA-256의 앞 16자리 hex다. 공용 구현은 [`services/hitl/`](../../services/hitl/)(Node·Python), 서명은 Gateway `approval.rs`이고 셋이 같은 벡터(`services/gateway/testdata/hitl-approval.cases.json`)로 테스트한다.

**키 배포:** `deploy/scripts/ensure-hitl-signing.sh` — Secret `aura/aura-hitl-signing`(없을 때만 생성) · ConfigMap `default/aura-hitl`(`AURA_HITL_ENFORCE` · `AURA_HITL_PUBLIC_KEYS`, 쉼표로 여러 개). Fission Function은 env를 줄 수 없어 ConfigMap을 `/configs/default/aura-hitl/`로 마운트한다. **ConfigMap이 없으면 Function이 뜨지 않으므로** 스크립트를 먼저 실행한다(`apply-product.sh` · `apply-ghcr-pin.sh`가 이 순서로 실행).

**키 교체:** 새 공개키를 ConfigMap에 추가 → Function 재특수화 → Secret 교체 · Gateway 재시작 → 2분 뒤 옛 공개키 제거.

**재사용 방지 한계(1단계):** `jti`는 파드 로컬 캐시로만 막는다(최선). 결속(`tool_call_id`+인자 해시)과 짧은 `exp` 때문에 재사용해도 "같은 동작을 승인 직후 한 번 더"로 제한된다. 클러스터 단위 1회성(NATS KV)은 2단계.

**에이전트 조임 한계:** `mcp_invoke`는 에이전트 `cfg`를 모르므로 `approval_required`(에이전트 조임)는 1차 게이트에서만 강제된다. 테넌트·플랫폼 정책은 2차까지 강제된다 — 우회를 막아야 하는 도구는 테넌트 정책으로 등록한다.

---

## 6. 감사

| 이벤트 (`AURA_EVENTS`) | 발행 | 내용 |
|------------------------|------|------|
| `aura.events.agent.hitl.requested` | `agent_invoke` | interrupt id · run · tool_call · server/version/tool · risk · `args_sha256` · principal · agent |
| `aura.events.agent.hitl.decided` | Gateway | + decision · decided_by · 편집 시 새 해시 · comment 유무 |
| `aura.events.agent.hitl.expired` | `agent_invoke` | + reason (`timeout` \| `cancelled`) |
| `aura.events.mcp.tool.approval_denied` | `mcp_invoke` | 2차 검증 거부 (우회 시도 신호) |

**기록:** `aura-control-admin`의 JetStream durable consumer `aura_control_hitl_audit`가 위 이벤트를 `control_audit`에 INSERT한다(§1 #6 — 쓰기 소유자 `svc-control`). `AURA_EVENTS` 90일 보관과 무관하게 PG에 남는다.

`control_audit`에 `detail JSONB` 컬럼을 추가한다(ensure `ADD COLUMN IF NOT EXISTS`).

| `action` | `resource_type` | `resource_id` | `actor` |
|----------|-----------------|---------------|---------|
| `hitl.requested` | `tool_call` | `<run_id>/<tool_call_id>` | run principal |
| `hitl.approved` / `hitl.edited` / `hitl.rejected` | `tool_call` | 〃 | decided_by |
| `hitl.expired` | `tool_call` | 〃 | `system` |
| `hitl.bypass_denied` | `tool_call` | 〃 | run principal |

`detail`에는 해시·식별자·등급만 넣고 인자 원문·comment 본문은 넣지 않는다(§9.3 · consumer가 허용한 키만 옮김). 행 `id`=이벤트 id라서 재전달돼도 중복되지 않는다. `shadow`에서 나온 행은 `detail.enforce="shadow"`다.

**`shadow` 기록:** `on`과 `shadow`는 같은 판정 함수를 쓴다. `on`에서 막히거나 승인을 물을 호출은 `shadow`에서 실행되면서 `hitl.requested`로 한 번 남는다.

| `detail.reason` | `on`에서 일어날 일 |
|-----------------|--------------------|
| 없음 | 승인을 묻는다 |
| §9의 agent 오류 코드(`approval_policy_unavailable` · `tool_denied_by_policy` · `approval_required_noninteractive` · `approval_args_too_large` · `approval_args_invalid` · `hitl_timeout`) | 묻지 않고 거부한다 |
| resolve 오류 코드(`acl_denied` · `not_found` 등) | 도구 서버를 찾지 못해 거부한다 |

- 도구 목록 조회(`action=list`)가 거부될 경우도 남는다. `tool`은 `*`이고 `args_sha256`은 없다. 그 에이전트는 `on`에서 그 서버의 도구를 하나도 쓰지 못한다.
- `deny` 도구는 `on`이면 목록에서 빠져 호출 자체가 없다. `shadow`에서는 목록에 남고, 호출되면 기록된다.
- `mcp_invoke`도 따로 판정해 `hitl.bypass_denied`로 보고한다. `agent_invoke`를 지난 호출은 두 이벤트가 같은 id(`hitl_event_id`)를 써서 먼저 저장된 것만 남는다 — JetStream 중복 제거(`Nats-Msg-Id`)와 `control_audit` 기본 키.
- 사람이 어떻게 답할지(거부·시간 초과·편집 오류)는 `shadow`로 알 수 없다.

Admin Audit 화면은 `hitl.*` 필터를 추가한다.

---

## 7. 추론 투명성 (3단계)

| 항목 | 설계 |
|------|------|
| 이벤트 | AG-UI `REASONING_START` · `REASONING_MESSAGE_START/CONTENT/END` · `REASONING_END` — Gateway 허용 목록에 추가 |
| 출처 | LLM Gateway가 공급자의 추론 요약(제공 시)을 스트림 조각의 별도 채널로 전달 · 미제공 모델은 이벤트 없음 |
| 저장 | Chat History `parts`에 `reasoning` 조각(요약 · 최대 길이 제한) |
| 테넌트 옵션 | 추론 표시 on/off (원문 노출이 정책상 불가한 테넌트) |
| 승인 카드 연결 | interrupt 직전 추론 요약을 승인 카드에 함께 표시 |

---

## 8. 단계

| 단계 | 범위 |
|------|------|
| **1** | 정책 DDL·resolve·Admin CRUD · `bindMcp` 게이트(Node/Python) · interrupt·결정·Ed25519 증명 · `mcp_invoke` 2차 검증 · 감사 consumer · Chat 승인 카드 · 플래그 `AURA_HITL_ENFORCE`(클러스터 공통) |
| **2** | AG-UI 1.1 interrupt·resume — `RUN_FINISHED outcome=interrupt` + `agent_checkpoints` 재개 · 장시간 대기 · `approver=group:<id>\|tenant_admin` + 승인 대기함 · `critical` 본인 승인 금지 · 클러스터 단위 `jti` · A2A `INPUT_REQUIRED` 연결 |
| **3** | 추론 이벤트(§7) |

**롤아웃:** `AURA_HITL_ENFORCE=off`(기본) → `shadow`(판정·이벤트만, 차단 없음) → `on`. `AURA_ACL_ENFORCE`와 같은 방식이다. 플래그는 클러스터 공통이고, 미등록=`auto`라서 실제로 막히는 것은 정책을 등록한 테넌트뿐이다. 단 `on`에서는 정책 조회 실패가 모든 테넌트의 도구를 막는다. 알 수 없는 값은 오타로 보고 `on`으로 다룬다.

플래그 변경: ConfigMap `default/aura-hitl` 수정 → agent/mcp Function 재특수화(이미 떠 있는 파드는 옛 값을 유지).

**`on` 전 선행 조건:** ① `aura-control-resolve`가 `tool_policies`를 돌려주는 이미지로 배포됨(아니면 모든 도구가 거부됨) ② Gateway가 토큰으로 호출자를 확인함 — `AURA_AUTHN_BYPASS`가 꺼져 있고(기본) `AURA_HMAC_SECRET`이 저장소 기본값이 아님. 아니면 남의 승인을 대신할 수 있다([`chat-authn-edge.md`](chat-authn-edge.md)) ③ `shadow` 기간의 `hitl.bypass_denied`(게이트를 거치지 않는 호출자)가 없음 ④ `shadow` 기간의 `hitl.requested` 중 `detail.reason`이 있는 행을 모두 확인함 — `on`에서 묻지 않고 막힐 호출이다(§6).

---

## 9. 오류 코드

| 코드 | 위치 | 의미 |
|------|------|------|
| `approval_policy_unavailable` | agent | 정책 조회 실패 (fail-closed) |
| `tool_denied_by_policy` | agent · mcp | `mode=deny` |
| `rejected_by_human` | agent | 사람이 거부 |
| `hitl_timeout` | agent | 대기 시간 초과 |
| `approval_args_invalid` | agent | 편집 인자가 스키마 불일치 |
| `approval_args_too_large` | agent | 인자 64KB 초과 |
| `approval_required_noninteractive` | agent | 비대화형 턴의 `required` 도구 |
| `approval_required` / `approval_invalid` | mcp | 2차 검증 실패 |
| `interrupt_not_pending` (409) | Gateway | 없거나 만료된 interrupt |

---

## 10. 검증 (TDD)

| 대상 | 테스트 |
|------|--------|
| 정책 합성 | 가장 엄격한 값 · 버전 NULL 상속 · `*` 우선순위 · 조임만 허용 · 조회 실패 차단 (Node·Rust resolve) |
| 게이트 | `required` → interrupt · 승인 시 실행 · 거부/타임아웃 → 도구 결과 · `deny` 목록 제외 · 비대화형 거부 · 서브에이전트 동일 (Node·Python) |
| Gateway | 소유자 외 403 · 만료 409 · 해시 재계산 · 편집 해시 · 서명 (Rust) |
| 2차 검증 | 증명 없음·위조·인자 변조·만료·서버 불일치 거부 · 번들의 직접 `aura.rpc.mcp.tool` 발행 차단 (Node·Python) |
| 감사 | 이벤트 → `control_audit` 행 · 멱등 · 원문 미포함 |
| 게이트 스크립트 | `check-hitl-approval.sh`(문서·DDL·selftest) · `smoke-hitl-approval-e2e.sh`(한 대에서 전 구간: 실제 Gateway·NATS·PG·핸들러·감사 consumer · Node/Python · 승인·편집·거부·타임아웃·차단·우회 · `shadow` 기록) |
