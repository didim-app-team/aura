# 인간 담당자 이관 (Escalation) (설계 · 미구현)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #9 · #12 · #13 · #18 · #19 · #21 · #22 · 「이것만은 하지 말 것」(헬프데스크 FSM 금지).  
일정: [ROADMAP.md](../../ROADMAP.md) 「인간 담당자 이관 (Escalation)」.  
관련 설계: [`hitl-approval.md`](hitl-approval.md) · [`agent-inject-contract.md`](agent-inject-contract.md) · [`chat-history-memory.md`](chat-history-memory.md) · [`bundle-identity.md`](bundle-identity.md) · [`services/agent-invoke/DESIGN.md`](../../services/agent-invoke/DESIGN.md).

**이 문서 범위:** 에이전트와 인간 담당자가 함께 서비스를 제공하는 도메인(고객 지원, 사내 IT·HR·재무 서비스 데스크 등 요청자 ≠ 담당자 구조)에서 에이전트가 응답을 멈추고, 인간 담당자가 이어서 판단·조치할 수 있도록 **참고 맥락(memory recall · 대화 이력 · 연결된 MCP 목록 · 실제 호출 파라미터/리턴값 + 인수인계 요약)**을 외부 채널·티켓 MCP로 전달한 뒤 런과 세션을 닫는 opt-in 설계.

**Non-goals:**
- **인간 담당자의 UI·큐·배정·도구 실행 환경은 전부 Aura 범위 밖** — 상담원 인박스, 티켓 보드, 스킬/근무시간 라우팅, 실시간 채팅 합류(Live Takeover), 담당자용 MCP 실행 콘솔을 Admin UI나 Chat UI에 두지 않는다(`ARCHITECTURE.md` 헬프데스크 FSM·옴니채널 게이트웨이 부활 금지).
- 뒤에 담당자 조직이 없는 1:1 업무 보조·개인 코파일럿 에이전트의 기본 탑재(기본값 비활성).
- 도구 실행 승인([`hitl-approval.md`](hitl-approval.md)) 대체 — HITL은 사람이 승인하면 **에이전트가 이어서 도구를 실행**하고, Escalation은 **에이전트가 손을 떼고 인간 담당자가 외부 도구로 처리**한다.
- 에이전트 간 대화 제어권 이전(agent-to-agent handoff) — 서브에이전트 도구 호출(`cfg.sub_agents`)과 별개이며 비채택.

---

## 1. 원칙

1. **서비스형 에이전트만 opt-in(`cfg.escalation`)으로 켠다.** 일반 코파일럿 에이전트에는 이관 도구를 노출하지 않는다.
2. **요약은 모델이, 사실 기록은 런타임이 채운다.** LLM에는 좁은 인자의 `escalate_to_human`만 노출해 이관 사유·요약·수집 사실·권장 조치만 작성하게 하고, **memory recall · 대화 history · 연결된 MCP 목록 · 도구 호출 파라미터/리턴값은 `agent_invoke` 핸들러가 실행 문맥에서 직접 조립**한다(토큰 낭비·누락·환각 방지).
3. **외부 전달은 기존 MCP 경계(`aura.rpc.mcp.tool`)만 쓴다.** 코어에 별도 헬프데스크 브리지나 웹훅 전송기를 만들지 않는다. 버전 고정(§1 #19)·Egress 등록(`aura-egress-proxy`)·도구 정책(`control_tool_policies`)을 그대로 따른다.
4. **접수 식별자(`reference_id`) 없이는 이관 완료로 알리지 않는다.** 런타임이 멱등 키를 주입해 중복 티켓 생성을 막고, 외부 MCP가 접수 번호(티켓 ID·스레드 URL 등)를 반환했을 때만 이관 성립으로 처리한다.
5. **이관 성립 즉시 런을 종료하고 세션을 잠근다(Bot Silence).** 접수 뒤 추가 LLM 추론 없이 `RUN_FINISHED`로 닫고, 같은 세션에서 에이전트가 계속 답해 인간 담당자의 응대와 섞이는 일을 막는다.
6. **시크릿·예산 경계를 지킨다.** 패킷의 모든 텍스트·인자·결과는 `maskSecrets`(`services/otel/mask.js` · Python 대칭)를 통과하며, MCP 시크릿 값과 recall 예산 밖 DB 원문·파일 바이트는 절대 실어 보내지 않는다.

---

## 2. 에이전트 설정 (`cfg.escalation`)과 트리거

```json
"escalation": {
  "target": {
    "server": "slack",
    "version": "1.0.0",
    "tool": "post_escalation",
    "overlay_id": "0193..."
  },
  "channel_label": "IT 지원팀 (#it-helpdesk)",
  "expected_sla": "영업시간 기준 2시간 이내",
  "include_mcp_schemas": true
}
```

- `target`의 `(server, version)`은 `cfg.tools[]`와 동일하게 생성 시 고정(§1 #19)하며, active·non-ephemeral 에이전트가 참조 중이면 retire를 `409 source_in_use`로 막는다([`bundle-identity.md`](bundle-identity.md) §6).
- `agent_invoke`는 `cfg.escalation`이 있을 때만 시스템 프롬프트에 `[Escalation]` 블록을 추가하고 내장 도구 `escalate_to_human`을 바인딩한다.

### 이관 트리거 (`trigger` 열거형)

감사·이관 원인 집계를 위해 자유 문자열 대신 고정 열거형을 쓴다.

| `trigger` | 조건 | 동작 규칙 |
|-----------|------|-----------|
| `user_requested` | 사용자가 사람·담당자 연결을 명시적으로 요청 | 설득·재질문 없이 **즉시** 호출 |
| `policy_boundary` | 한도 초과·예외 승인·규정상 AI 단독 처리 불가 | 확인된 조건과 정책 경계를 요약해 호출 |
| `repeated_failure` | 같은 요청이 반복 실패하거나 대화가 공전 | 시도한 내용과 막힌 지점을 적어 호출 |
| `out_of_scope` | 연결된 지식·도구 범위 밖의 질문 | 답을 추측하지 않고 미해결 질문을 담아 호출 |
| `tool_error` | 필수 MCP·외부 시스템 장애로 완수 불가 | 실패한 도구·오류 코드와 함께 호출 |

---

## 3. 전달 컨텍스트 패킷 (`EscalationContextPacket`)

인간 담당자가 사용자에게 같은 정보를 다시 묻지 않고, 자신의 업무 환경에서 동일한 MCP 도구나 백오피스를 써서 바로 이어받을 수 있도록 6개 블록을 전달한다.

```json
{
  "schema_version": "1",
  "envelope": {
    "idempotency_key": "sha256(tenant_id:session_id:turn_id)",
    "tenant_id": "...",
    "session_id": "...",
    "run_id": "...",
    "turn_id": "...",
    "principal_id": "...",
    "agent": { "name": "it-support-agent", "version": "1.2.0" },
    "created_at": "2026-12-24T01:30:00Z"
  },
  "handoff_note": {
    "trigger": "policy_boundary",
    "summary": "사용자가 퇴사자 Google Drive 폴더 소유권 이전을 요청함. 계정 상태는 확인했으나 관리자 예외 승인이 필요한 작업임.",
    "collected_facts": { "target_email": "kim@example.com", "folder_id": "1AbC..." },
    "recommended_next_step": "소속 부서장 확인 후 gdrive 권한 이전 실행"
  },
  "memory_recall": {
    "this_session": [{ "memory_type": "short_term", "content": "..." }],
    "other_sessions": [{ "memory_type": "long_term", "content": "...", "session_id": "..." }]
  },
  "conversation_history": {
    "messages": [
      { "role": "user", "content": "..." },
      { "role": "assistant", "content": "..." }
    ],
    "current_input": {
      "text": "...",
      "attachments": [{ "content_ref": "refs/...", "filename": "request.pdf", "mime_type": "application/pdf", "size_bytes": 48210 }]
    }
  },
  "available_mcp_tools": [
    {
      "server": "gdrive",
      "version": "1.0.0",
      "tool": "get_file_metadata",
      "description": "...",
      "input_schema": { "type": "object", "properties": { "fileId": { "type": "string" } } },
      "effective_policy": { "mode": "auto", "risk": "low" }
    }
  ],
  "tool_invocations": [
    {
      "seq": 1,
      "agent": "it-support-agent",
      "server": "gdrive",
      "version": "1.0.0",
      "tool": "get_file_metadata",
      "tool_call_id": "call_01",
      "arguments": { "fileId": "1AbC..." },
      "result": { "name": "인수인계", "owners": ["kim@example.com"] },
      "status": "complete",
      "truncated": false
    }
  ]
}
```

### 블록별 생성·절삭 규칙

| 블록 | 작성 주체 | 원천 및 보호 규칙 |
|------|-----------|-------------------|
| `envelope` | `agent_invoke` | 실행 task 메타 + `(tenant_id, session_id, turn_id)` SHA-256 멱등 키 |
| `handoff_note` | LLM (`escalate_to_human` 인자) | `trigger` 열거형 검증 · `summary`/`recommended_next_step` 각 2 KiB, `collected_facts` 8 KiB 상한 |
| `memory_recall` | `agent_invoke` | 턴 시작 `aura.rpc.memory.recall`의 `packRecallItems` + `splitMemory` 결과 그대로 사용([`agent-inject-contract.md`](agent-inject-contract.md) 합계 ≤2048 토큰 · PG 직접 조회 및 예산 밖 덤프 금지) |
| `conversation_history` | `agent_invoke` | task `messages`(최근 12개 · 메시지당 2000자 · 합계 6000자) + 현재 `input.text` + 첨부 `content_ref` 메타(파일 바이트 미포함) |
| `available_mcp_tools` | `agent_invoke` | 에이전트에 선언된 `cfg.tools`의 `tools/list` 확장 목록 + `tool_policies` 유효 모드(`deny`로 숨겨진 도구도 `mode: "deny"`로 포함해 에이전트가 왜 실행하지 못했는지 담당자에게 표시). `include_mcp_schemas=false`면 `input_schema` 생략. 시크릿·오버레이 값 제외 |
| `tool_invocations` | `agent_invoke` | `bindMcp`·서브에이전트 래퍼가 실제 호출 시점에 기록한 인자(`arguments`)와 반환값(`result`)·오류(`approval_denied` 포함). 각 필드 `maskSecrets` 적용 후 8 KiB 절삭(`truncated: true`) |

직렬화한 패킷 전체 크기는 **200 KiB**를 넘지 않게 제한한다(`aura.rpc.mcp.tool` 기본 256 KB 한도 준수 — 초과 시 `include_mcp_schemas` → 오래된 `conversation_history.messages` → `tool_invocations[].result` 순으로 줄이고 `truncated: true` 표기).

---

## 4. 실행 흐름 · 런 종료 · 세션 잠금

1. **도구 호출:** 모델이 `escalate_to_human(trigger, summary, collected_facts, recommended_next_step)`을 호출하면 `agent_invoke`가 `EscalationContextPacket`을 조립해 `cfg.escalation.target` MCP 도구를 `aura.rpc.mcp.tool`로 호출한다(대상 도구의 정책이 `required`면 기존 [`hitl-approval.md`](hitl-approval.md) 승인 게이트를 그대로 거친다).
2. **접수 확인:** 대상 MCP 도구는 `{ reference_id: string, channel?: string, expected_sla?: string }` 형태를 반환해야 한다.
   - `reference_id`가 비어 있거나 호출이 실패하면 이관으로 처리하지 않고 도구 오류(`escalation_delivery_failed`)를 모델에 돌려주어, 사용자에게 전달 실패를 사실대로 알리게 한다.
3. **런 즉시 종료:** `reference_id`가 확인되면 추가 모델 호출 없이:
   - `aura.stream.<run_id>`에 `CUSTOM name=escalation.handed_off`(`{ referenceId, channel, expectedSla, trigger }`) 발행
   - `aura.events.agent.escalated` 발행(원문·인자 제외 — `tenant_id`, `session_id`, `run_id`, `agent`, `version`, `trigger`, `target_server`, `target_version`, `target_tool`, `reference_id`, `packet_sha256` → `svc-control`이 `control_audit`에 적재)
   - `aura.tasks.memory.capture` payload에 `escalation` 메타(`reference_id`, `channel`, `expected_sla`, `trigger`, `escalated_at`)와 `parts`의 `{ type: "escalation", ... }` 조각을 함께 실어 보내고 `RUN_FINISHED`로 런을 닫는다.
4. **세션 잠금(Bot Silence):**
   - `memory_chat_sessions`에 이관 메타가 기록된 세션은 Chat UI에서 접수 안내 카드(접수 번호·담당 채널·예상 응답 시간)를 표시하고 입력창을 잠근 채 **「새 대화 시작」**으로만 새 `session_id`를 열게 한다.
   - 이미 이관된 `session_id`로 들어오는 후속 `agent.invoke`는 `409 session_escalated`로 거부해 봇이 끼어들지 않게 한다.
5. **외부 헬프데스크가 앞단일 때(A2A 참고):**
   - 외부 상담 시스템이 대화를 소유하고 Aura를 A2A로 호출하는 구조(A2A P3 inbound · 미결정)에서는 별도 티켓 MCP를 부르지 않고 A2A `TASK_STATE_INPUT_REQUIRED`(또는 `TASK_STATE_REJECTED`) 아티팩트에 같은 `EscalationContextPacket`을 실어 앞단 시스템에 제어권을 넘긴다.

---

## 5. 개인정보 파기 (`compliance.erase`)와의 경계

- Aura 내부에 남는 세션(`memory_chat_sessions`), 원문 조각(`memory_chat_messages`), 기억(`memory_*`), 체크포인트(`agent_checkpoints`)는 기존 [`compliance-erase.md`](compliance-erase.md) 절차가 그대로 삭제한다.
- 외부 Slack·티켓 시스템으로 이미 전송된 `EscalationContextPacket`은 Aura 밖 사본이다. 이를 [`compliance-erase.md`](compliance-erase.md) «확인하지 않는 범위»의 `external_providers` 삭제 요청에 포함할지는 2026-12-30 결정에서 정하지 않았다(§6). 포함하기로 하면 `control_audit`에 남은 `target_server`·`reference_id`(사용자 ID는 탈퇴 시 가명화)가 운영자의 추적 단서가 된다.

---

## 6. 구현 전에 정할 것

1. **대상 MCP 입출력 계약** — 이관 수신 도구의 인자 키(`packet`)와 응답(`{ reference_id }`)을 표준 규약으로 고정할지, 기존 `mcp_connectors/slack` 등에 공용 액션/어댑터를 추가할지.
2. **세션 재개 허용 여부** — 이관된 세션을 영구 잠금(새 세션으로만 대화)으로 둘지, 사용자가 명시적으로 잠금을 풀고 AI 대화를 이어가는 `reopen`을 허용할지.
3. **긴 대화의 원문 전달 범위** — 최근 12개 메시지 + `memory_recall` 요약만으로 충분한지, 앞선 전체 원문을 임시 `content_ref`로 묶어 참조만 넘길지.
4. **설정 노출 범위** — 초기에는 Admin 번들/소스 등록(`cfg.escalation`)에서만 설정할지, Chat `CreateAgentModal`에도 노출할지.
5. **외부 이관 패킷의 파기 처리** — 외부 시스템으로 보낸 `EscalationContextPacket`을 `external_providers`의 운영자 수동 삭제 요청 대상에 포함할지.
