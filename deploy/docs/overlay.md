# AURA Overlay 설계

**상태** 위임 Principal 방식 확정 · 공통 Overlay 없음 · 테넌트별 전환 지원 · 구현 전환 전(현행 코드와의 차이는 §7.4). [Admin과 Chat의 에이전트 생성 원칙](../../ARCHITECTURE.md#aura-admin과-chat의-에이전트-생성-원칙)을 적용한다.

**결정** 설정은 **Principal**에 귀속한다. 같은 사람이 같은 MCP 버전을 쓰더라도 Agent마다 다른 계정과 설정을 선택할 수 있도록, 사람이 Agent를 통해 도구를 쓰는 경우에는 그 행위 주체를 **위임 Principal** 하나로 본다. Overlay는 `(Principal, 대상 Bundle 버전)`마다 하나이고 그 아래에 필드별 Binding을 둔다. 실행 시에는 호출한 Principal과 정확히 일치하는 Overlay만 사용한다. 사용자는 허용된 항목을 최초 등록하고, 이후 Binding 변경은 관리자가 담당한다.

## 1. 설계가 바뀐 이유

### 1.1 Bundle과 Overlay에서 개인 Binding까지

초기에는 Bundle에 함수와 기본 설정을 등록하고, 관리자가 특정 Principal의 `user_meta.config`를 덮어썼다. 사용자가 직접 Notion API Key를 연결하려면 입력 가능한 항목을 확인하고, 프로필에 등록한 Secret을 선택하고, 항목별로 연결을 해제할 수 있어야 했다. 이 요구를 위해 개인 Binding이 도입됐다.

두 기능이 병존하면서 같은 필드에 두 값이 생겼다. 예를 들어 관리자가 Bob의 Overlay에 timeout 60을 저장해도, MCP 실행기가 사용자 수정 가능 항목에서 Bob의 Binding 45를 선택하면 실제 실행값은 45다. 관리자가 Bob을 대신해 설정을 바꾸려면 어느 값을 수정해야 하는지 불명확했다.

### 1.2 왜 Overlay 하위에 Binding을 두는가

| 후보 | 장점 | 비용 |
|---|---|---|
| Overlay 한 행에 필드별 JSON 저장 | 한 번에 조회하고 복사하기 쉽다 | Secret 참조 무결성과 사용처 검색을 별도로 처리한다 |
| 필드마다 Overlay 한 행 저장 | 필드별 수정과 Secret 외래키를 지원한다 | 대상·권한 범위가 반복되고 묶음별 변경 이력을 따로 관리한다 |
| Overlay 한 개에 여러 Binding 저장 | 묶음의 대상과 변경 단위를 한 번 정의하고, 각 필드의 참조를 개별 관리한다 | 부모 생성, 중복 방지, 빈 묶음 처리와 조인이 필요하다 |

**선택 근거.** Bob이 두 Agent에 같은 Secret S1을 연결했다면 삭제 전에 두 사용처를 찾아야 한다. 두 관계형 후보 모두 Secret ID 조회와 외래키로 이를 지원한다. 여기에 관리자가 한 Agent의 접속 주소와 인증 정보를 함께 변경하는 경우를 고려했다. 두 값을 같은 Overlay ID와 Revision으로 검토하고 한 트랜잭션에서 확정하면 변경 도중 새 주소에 이전 인증 정보를 보내는 일을 막을 수 있다. 이 두 요구를 함께 충족하기 위해 부모와 자식 구조를 선택했다.

### 1.3 왜 Policy와 Configuration을 구분하지 않는가

처음에는 관리자 강제값을 해제하면 기존 사용자 값이 자동 복원되도록 두 계층을 검토했다. 최종 요구는 관리자가 특정 Principal의 실제 값을 직접 수정하는 것이다. Bob의 45를 관리자가 60으로 변경하면 저장값은 60이다. Bob은 등록된 값을 다시 바꿀 수 없다. 감사 이력에는 변경자와 변경 사실을 기록하며 Secret 평문은 남기지 않는다.

따라서 별도의 Policy Overlay, 전체 사용자 강제 정책, `DEFAULT / ENFORCED` 우선순위는 두지 않는다.

### 1.4 왜 위임 Principal인가

Bob이 주간보고서 Agent에서 회사 Notion을 쓰다가 개인일정 Agent에 개인 Notion을 연결한다. 두 Agent 모두 `notion@1.2`를 사용한다. `(Bob, notion@1.2)`만으로 설정을 찾으면 두 번째 저장이 회사 보고서의 인증 계정까지 바꾼다.

| 후보 | 판단 |
|---|---|
| Principal + MCP 버전 | 현재 흐름과 호환되지만 두 Agent의 설정을 분리할 수 없다 |
| Agent Overlay에 모든 MCP 입력 포함 | 임의의 ZIP 함수가 런타임에 선택하는 MCP까지 미리 열거하려면 별도 의존성 계약이 필요하다 |
| Principal + MCP 버전 + 호출 Agent 컬럼 | 분리는 되지만 Overlay 키와 RPC에 Principal 밖의 두 번째 주체 개념이 생긴다. 직접 호출과 Agent 경유 호출의 조회 규칙이 갈라진다 (PR 55 구현, §7.4) |
| Principal에 `agent_id` 같은 구분 필드 추가 | Principal을 "사람"으로 가정하게 된다. Principal은 사람·서비스 계정·서비스를 구분하지 않는 행위 주체 식별자다 |
| **위임 Principal** | "Bob이 Agent A를 통해 일하는 주체"를 그 자체로 하나의 Principal로 둔다. Overlay 키와 조회 규칙은 Principal 하나로 유지된다 |

**위임 Principal을 확정한다.** MCP 입력 명세는 MCP 버전에 그대로 두고, 실제 값은 호출한 Principal로 구분한다. 플랫폼이 Agent의 도구 호출에 위임 Principal을 부여하므로 Admin의 커스텀 ZIP과 Chat의 표준 도구 목록이 같은 규칙을 쓴다. 플랫폼은 `cfg.tools`를 모든 함수에 강제하지 않는다.

## 2. Principal과 위임

### 2.1 Principal

- Principal은 **행위 주체 식별자** `{tenant_id, principal_id}`다. 사람, 서비스 계정, 위임 Principal을 구분하는 필드를 두지 않는다. 모든 Principal은 같은 형태로 전달되고 같은 규칙으로 Overlay를 찾는다.
- AuthN 엣지가 발급하는 Principal(`verify_principal`)은 그대로다. 위임 Principal은 토큰으로 발급되지 않으며 외부 요청에서 받지 않는다.

### 2.2 위임 Principal

**최초 주체 S가 Agent 버전 A를 통해 플랫폼 도구를 호출할 때의 행위 주체**를 위임 Principal `P(S, A)`로 둔다.

- `S`(`on_behalf_of`)는 항상 위임되지 않은 Principal이다. 위임은 중첩하지 않는다.
- `A`(`via_source_meta_id`)는 MCP를 **직접 호출한** Agent 버전의 `source_meta.id`다. A → B → MCP라면 B다. 버전 단위이므로 공유 Agent의 새 버전이 사용자가 맡긴 Secret을 자동으로 이어받지 않는다.
- 위임 관계는 Principal의 필드가 아니라 별도 사실로 저장한다. 같은 `(tenant, S, A)`에 위임 Principal은 하나다.

```
control_principal_delegations
  tenant_id, principal_id (PK, 불투명 ID · Control 발급), on_behalf_of, via_source_meta_id,
  created_at
  UNIQUE (tenant_id, on_behalf_of, via_source_meta_id)
  via_source_meta_id → source_meta(id) ON DELETE CASCADE · FORCE RLS
```

- **발급자는 svc-control 하나다.** 실행 경로(Agent Resolve)와 설정 저장 경로가 같은 멱등 함수 `ensureDelegation(tenant, S, A)`를 쓴다. ID는 추측할 수 없는 값(무작위 UUID)으로 발급한다.
- `principal_id` 공간은 하나다. 위임 Principal ID와 일반 Principal ID가 겹치지 않도록 `control_principals` 생성과 위임 발급이 서로의 ID를 거부한다.

### 2.3 실행 주체 규칙

| 구간 | 실행 Principal |
|---|---|
| Chat·API → Gateway → Agent 실행 (`aura.tasks.agent.invoke`) | `S` — run 소유, 대화·메모리, Agent ACL은 최초 주체 기준 |
| Agent → Sub Agent 실행 | `S` |
| Agent → MCP 도구 실행 | `P(S, 직접 호출한 Agent 버전)` |
| MCP 직접 실행 (Agent 없음) | `S` |
| 위임 Principal로 Agent 실행 요청 | 거부 (위임은 중첩하지 않는다) |

### 2.4 권한

위임 Principal에는 ACL을 따로 부여하지 않는다. `P(S, A)`의 권한은 다음의 교집합으로 계산한다.

1. **S의 권한** — S의 MCP grant와 그룹. S의 권한이 회수되면 P도 즉시 차단된다.
2. **A의 유효성** — A가 Active이고 S가 A를 볼 수 있다.
3. **A의 도구 선언** — A가 `cfg.tools`를 선언했다면 대상 MCP 버전이 그 안에 있어야 한다. 선언이 없는 커스텀 ZIP은 1·2만 적용한다.

Secret의 소유자는 S다. P의 Overlay는 **S가 소유한 Secret**과 허가된 공용 참조만 연결할 수 있다.

## 3. 저장 단위 — Principal × 대상 Bundle 버전

| 객체 | 책임과 주요 필드 |
|---|---|
| Bundle Version | `source_meta.id`로 특정 버전을 식별한다. Config 기본값, 입력 명세, 사용자 최초 입력 허용 여부를 가진다 |
| Principal | 실행 설정의 귀속 대상. 사람·서비스 계정·위임 Principal 모두 같다. 변경을 수행한 관리자와 구분한다 |
| Delegation | 위임 Principal의 `on_behalf_of`·`via_source_meta_id` (§2.2) |
| Overlay | `id, tenant_id, principal_id, source_meta_id, kind, revision, updated_at` · `UNIQUE (tenant_id, principal_id, source_meta_id)` |
| Binding | `overlay_id, input_name, value \| user_secret_id, secret_owner_id, assigned_by_admin`. 일반 값 또는 허가된 Secret 참조 중 하나. `secret_owner_id`는 Overlay Principal의 Secret 소유자(위임이면 S) |
| Secret | 소유자와 사용 권한을 관리한다. Binding은 `(tenant_id, secret_owner_id, user_secret_id)`로 소유권 외래키를 건다 |

**공통 Overlay는 두지 않는다.** Overlay 키는 Principal과 대상 버전뿐이며, 대상 종류에 따른 예외 제약도 없다.

| Principal | 대상 버전 | Binding 예시 |
|---|---|---|
| Bob | weekly-report@3 | language = ko — Agent 자체 설정 |
| Bob | notion@1.2 | api_key → S0 — Bob이 MCP를 직접 실행할 때 |
| P(Bob, weekly-report@3) | notion@1.2 | api_key → S1, page = weekly |
| P(Bob, personal-schedule@1) | notion@1.2 | api_key → S2, page = personal |
| P(svc-report, weekly-report@3) | notion@1.2 | api_key → S3, page = nightly |

- Binding은 `(overlay_id, input_name)`으로 유일하다. 같은 Principal의 같은 MCP 버전에서 여러 Tool은 설정을 공유한다.
- 첫 저장 시 Overlay와 Binding을 함께 생성한다. 같은 요청 범위의 변경은 Revision 검사 후 원자적으로 저장한다. 마지막 Binding을 지우면 설정이 없는 상태로 처리한다. Overlay 삭제는 하위 Binding만 정리하며 Secret 원본은 유지한다.

## 4. 등록과 실행

### Admin

1. 개발자는 ZIP과 함께 `config.defaults.json`, `config.schema.json`을 제공할 수 있다. 기존 자유 형식 Config와 플랫폼 기본 Agent도 지원한다.
2. 관리자는 등록 시 입력 명세와 기본값을 확인하고 필드별 `user_editable`을 결정한다.
3. 등록 시 형식·명세·타입을 검증한다. `required=true`이고 유효한 기본값·공용 참조가 없으며 `user_editable=false`이면 **관리자 사후 할당**으로 판단한다. 등록을 허용하고 관리자 설정 필요 상태를 표시한다.
4. `ACTIVE` 전환은 개별 Principal의 Overlay 존재 여부와 분리한다. 실행 시에는 실제 필수값과 권한을 다시 확인한다.
5. 관리자는 **Principal을 골라** Overlay를 생성·수정·삭제한다. Agent를 통한 사용에 설정을 넣으려면 "S가 A로 사용"을 지정해 위임 Principal을 얻고(§7.2 `POST /v1/principals/delegations`), 그 Principal의 Overlay를 편집한다. Overlays 목록은 위임 Principal을 `S · via A`로 표시한다. 같은 Secret을 여러 Agent에서 사용하려면 각 위임 Principal의 Overlay에 참조를 연결한다.

### Chat

[McpInputsPanel](../../services/chat-ui/src/components/McpInputsPanel.tsx)과 [CreateAgentModal](../../services/chat-ui/src/components/CreateAgentModal.tsx)의 화면은 유지한다. 최초 입력 시에는 Agent 버전이 없고, 프롬프트 수정 후에는 임시 버전이 바뀔 수 있다.

1. 선택한 MCP별 입력값과 Secret ID를 Draft에 보관한다. 생성 중 기존 개인 Binding을 변경하지 않는다.
2. 적용·테스트·배포 시 임시 Agent 버전 A를 확보하고, 선택된 MCP 버전별로 `P(나, A)`의 Overlay에 저장한다. 사용자는 위임 Principal ID를 다루지 않는다 — API에 Agent 버전을 주면 Control이 위임 Principal로 바꾼다. 저장에 실패하면 테스트나 배포를 진행하지 않는다.
3. 임시 버전이 바뀌면 남은 MCP의 Draft를 새 `P(나, A')`에 다시 검증해 저장한다. 관리자 지정값이나 배포된 설정을 Draft 저장으로 덮어쓰지 않는다.
4. 배포 후 사용자는 Overlay를 직접 관리할 수 없다. 공유받은 Agent는 채팅 전 점검에서 `P(나, A)`에 **미등록 필수 항목 중 사용자 입력이 허용된 항목**만 최초 등록한다. 관리자가 제공해야 하는 값이 없으면 실행을 차단한다. 동시에 등록할 때도 서버는 기존 Binding 덮어쓰기를 거부한다.
5. **사용 가능한 최신 Active 버전만 표시한다.** Active 상태와 ACL을 확인하고 관리자 전용 필수값을 공급할 수 없는 버전을 제외한다. 신규 Agent의 MCP 선택에는 아직 위임 Principal이 없으므로 다른 Agent의 위임 Principal Binding으로 이 조건을 충족할 수 없다. 남은 버전 중 동일 Bundle별 `created_at DESC, id DESC` 첫 행을 선택한다. 기존 연결 버전은 그대로 유지한다.
6. 생성 취소와 Agent 삭제는 기존 임시 버전 정리 및 Retire 흐름을 따른다. 다른 Principal의 설정과 Secret 원본은 유지한다.

### Secret 삭제와 교체

어떤 Overlay의 Binding이라도 참조하면 일반 삭제를 차단하고 조회 권한이 있는 사용처를 안내한다. 사용처 조회 범위는 S 자신과 `on_behalf_of = S`인 위임 Principal이다. 일반 사용자는 강제 삭제로 Binding을 우회 해제할 수 없다. Secret ID를 유지한 값 교체는 허용하며 같은 원본을 참조하는 모든 연결에 반영된다.

### Runtime

예시: Bob이 Chat에서 `weekly-report@3`(A)에게 요청하고, A가 `notion@1.2`를 호출한다.

1. Gateway는 토큰에서 `S = Bob`을 얻고 `principal = Bob`으로 Agent 실행을 큐에 넣는다.
2. agent-invoke가 `resolve(agent, weekly-report, 3, principal = Bob)`을 호출한다. Control은 Bob의 A 접근 권한을 확인하고 `ensureDelegation(T, Bob, A)`로 위임 Principal을 확보해 응답의 `tool_principal`로 돌려준다.
3. A가 도구를 호출하면 플랫폼이 묶어 둔 MCP 호출 함수가 요청의 `principal`을 `tool_principal`로 **덮어쓴다**. 번들 코드가 넣은 principal은 무시한다. Sub Agent B로 들어가면 B의 Resolve가 돌려준 `P(Bob, B)`를 B의 도구 호출에 쓴다.
4. mcp-invoke가 `resolve(mcp, notion, 1.2, principal = P(Bob, A))`를 호출한다. Control은
   1. 위임 관계에서 `(Bob, A)`를 찾아 §2.4의 권한을 계산하고,
   2. `(P(Bob, A), notion@1.2)` Overlay를 **정확히 일치하는 것만** 조회하고,
   3. Secret 소유자가 Bob인지 확인한 뒤 참조를 돌려준다.
5. 필드별로 **해당 Binding → Bundle 기본값 또는 등록된 공용 참조 → 미설정** 순서로 결정한다. `false`와 `0`은 값이다. 선택된 Secret이 폐기되거나 사용 권한이 없으면 다른 인증 정보로 대체하지 않고 실행을 차단한다.

- `P(Bob, A)`의 Overlay가 없을 때 `Bob`이나 다른 위임 Principal의 Overlay로 대체하지 않는다. 필요한 항목이 있으면 `inputs_required`로 반환한다.
- MCP를 직접 실행하면 실행 Principal이 `Bob`이므로 `(Bob, notion@1.2)` Overlay를 쓴다. 직접 실행에 대한 예외 규칙은 없다.
- `user_editable`은 사용자 최초 입력 허용 여부다. 기존 Binding의 수정·삭제 권한을 부여하지 않는다. Secret 평문은 실행 직전에만 해석하며 Draft, 감사 로그, Agent 정의에 기록하지 않는다.
- 위임 Principal 부여 대상은 플랫폼이 중개하는 MCP 호출이다. ZIP 함수의 외부 API 직접 호출에는 이 계약을 적용할 수 없다.

### 신뢰 경계

- 실행 Principal은 **플랫폼만 정한다.** Gateway는 토큰에서, agent-invoke는 Resolve가 발급한 `tool_principal`로 정한다. 요청 본문이나 번들이 넣은 principal은 덮어쓴다.
- Control은 위임 Principal을 받을 때마다 위임 관계와 S의 권한을 다시 확인한다. ID를 모른다는 사실을 권한으로 쓰지 않는다.
- mcp-invoke와 Resolve 내부 RPC는 플랫폼 서비스만 호출할 수 있어야 한다.

## 5. 수용 시나리오

| 검증 상황 | 기대 결과 |
|---|---|
| Bob이 동일 MCP 버전을 쓰는 두 Agent에 S1과 S2를 각각 연결 | 서로 다른 위임 Principal의 Overlay다. 한쪽을 수정·삭제해도 다른 쪽의 실제 호출 계정이 유지된다 |
| A가 Sub Agent B를 통해 MCP를 호출 | `P(Bob, B)`로 실행되어 B 단독 실행과 같은 설정(S2)을 쓴다. Agent·Sub Agent 실행 자체는 Bob이다 |
| Bob이 MCP를 직접 실행 | `(Bob, MCP)` Overlay를 쓴다. 위임 Principal의 설정을 쓰지 않는다 |
| 생성 중 Secret 선택 후 취소, 테스트 후 프롬프트 수정 및 재배포 | 기존 Agent에 영향이 없고 Draft는 새 임시 버전의 위임 Principal로 재검증해 저장된다 |
| Alice가 만든 Agent를 Bob과 서비스 계정이 실행 | 각자의 위임 Principal 설정만 사용한다. 제작자 또는 다른 Agent의 개인 Secret을 사용하지 않는다 |
| 관리자가 `P(Bob, A)`의 timeout을 45에서 60으로 수정 | 다음 실행에 60이 적용되고 Bob이 기존 값을 덮어쓰거나 삭제하려는 요청은 거부된다 |
| 표준 tools 키가 없는 ZIP이 플랫폼 MCP 호출 함수를 사용 | 등록이 가능하고 실제 호출 Agent의 위임 Principal로 설정을 조회한다 |
| 번들이 MCP 요청의 principal을 다른 값으로 바꿔 보냄 | 플랫폼이 `tool_principal`로 덮어쓴다 |
| 위임 Principal로 Agent 실행 요청, 위임 관계 없는 ID, 권한 없는 Secret, 필수값 누락 | 차단하고 원인을 구분한다. 다른 Principal의 값을 적용하지 않는다 |
| Bob의 MCP grant 회수 | `P(Bob, *)`의 해당 MCP 호출도 즉시 차단된다 |
| 신규 Agent의 MCP 선택 시 v2의 관리자 필수값이 없고 v1은 사용 가능 | v1을 표시한다. 다른 Agent의 위임 Principal에 등록한 v2 Binding은 신규 선택 조건을 충족하지 않는다 |
| 공유 Agent의 최초 입력과 Secret 삭제 | 누락된 허용 필드만 최초 저장한다. 사용 중인 Secret은 삭제할 수 없고 ID를 유지한 교체는 가능하다 |

## 6. 공통 Overlay를 두지 않는 이유와 운영 영향

Agent별 Binding이 같은 필드를 두고 충돌하거나, 관리자가 한 번 연결한 인증 정보가 미래의 Agent에 자동 전달되는 일을 막는다. 번들에 등록된 기본값과 공용 Secret 참조는 기존대로 사용할 수 있다.

- **신규 Agent 생성** — 관리자만 제공할 수 있는 MCP 필수값이 Bundle에 없으면 해당 버전을 Chat의 신규 선택 목록에서 제외한다.
- **기존 Agent와 서비스 계정** — 관리자가 "S가 A로 사용"의 위임 Principal을 지정해 필요한 필드만 등록한다. 다른 Agent에는 별도의 연결이 필요하다.
- **기존 데이터** — 기존 `control_input_bindings`는 `(S, MCP 버전)`의 설정, 즉 **S가 MCP를 직접 실행할 때의 Overlay**로 그대로 옮길 수 있다. Agent 경유 실행에는 쓰이지 않으므로, Agent별로 필요한 값은 검토된 매핑으로만 위임 Principal에 복사하거나 재입력을 받는다. 모든 Agent에 개인 Secret을 일괄 복제하지 않는다.

## 7. 전환과 운영

### 7.1 적용 범위

- 전환 단위는 테넌트다. Control Admin과 Resolve가 같은 ConfigMap의 테넌트 목록을 읽고, 최초 설치 기본값은 비어 있다. 스위치 이름은 구현 PR에서 `aura-overlays` / `AURA_OVERLAY_TENANTS`로 바꾼다. 설정 변경은 두 Deployment를 모두 재시작해야 반영된다.
- 최신 버전은 `created_at DESC, id DESC`로 정한다. 배포한 Agent의 새 버전은 새 위임 Principal이므로 과거 설정이 자동으로 따라가지 않는다.
- 일반 Retire는 실행을 차단하고 이력을 보존한다. 임시 Source GC는 그 버전을 대상으로 하는 Overlay와 그 버전을 `via`로 쓰는 위임 Principal 및 그 Overlay를 같은 트랜잭션에서 정리한다. Secret 원본은 남는다.

### 7.2 API 형태

| API | 형태 |
|---|---|
| Agent Resolve 응답 | `control.resolve.done`에 `tool_principal: {id, tenant_id}` 추가. 전환 테넌트에서만 채운다 |
| MCP 요청 (`aura.rpc.mcp.tool` · `aura.tasks.mcp.invoke`) | `principal`이 곧 실행 Principal. Agent를 구분하는 필드를 따로 두지 않는다 |
| `GET/PUT /v1/me/inputs/{source_id}?agent={agent_source_id}` | `agent`가 있으면 Control이 `P(나, agent)`로 바꿔 조회·저장. 없으면 생성용 명세(GET) 또는 나 자신의 Overlay. 클라이언트는 위임 Principal ID를 보내지 않는다 |
| `POST /v1/principals/delegations` (Admin) | `{on_behalf_of, agent_source_id}` → 위임 Principal 발급·조회(멱등) |
| `PUT/DELETE /v1/sources/{id}/overlays/{principal_id}` (Admin) | Principal 하나로 Overlay를 지정. 생성 시 revision 0, 수정·삭제 시 목록의 revision. 삭제는 사유 필수 |
| `GET /v1/sources/{id}/overlays` (Admin) | 행마다 위임 관계(`on_behalf_of`, `via`)를 함께 반환해 `S · via A`로 표시 |

### 7.3 이관 절차

1. 추가 DDL(위임 테이블, Principal × 대상 버전 Overlay)을 적용하고 Control과 두 언어의 Agent·MCP 실행기, UI를 전환 전 모드로 배포한다.
2. 이관 도구로 값 없이 건수·참조·충돌을 집계한다. RLS가 적용되는 계정과 `AURA_ACL_ENFORCE=1`을 사용한다.
3. 기존 `control_input_bindings`를 `(S, MCP 버전)` Overlay로 옮긴다. `user_meta`와 충돌하는 필드는 관리자가 재설정한다.
4. Agent 경유 사용에 필요한 값은 실제 사용처를 확인한 `{principal_id, agent_source_id, source_meta_id, input_names}` 매핑만 위임 Principal로 복사한다. 검증 후 `--apply`로 Overlay별로 커밋하며 기존 행은 덮어쓰지 않는다.
5. 대상 테넌트의 쓰기와 실행을 멈추고 변경분을 다시 검증한 뒤 스위치에 테넌트를 추가한다. 격리된 검증 호출로 A·B·직접 호출의 참조 ID, ACL 회수, 공유 Agent 최초 입력을 비교한 후 트래픽을 재개한다.
6. 신규 쓰기 전에는 목록에서 테넌트를 빼고 양쪽을 함께 재시작해 복귀한다. 신규 쓰기 후에는 실행과 쓰기를 차단하고 신규 데이터를 보존한 상태로 호환 버전을 복구한다.

### 7.4 현행 구현(PR 55)에서 바뀌는 점

PR 55는 Overlay 행과 MCP RPC에 Agent 구분 필드(`context_agent_id`·`via_agent`)를 따로 뒀다. 전환된 테넌트가 없는 상태에서 Phase 6.5가 이 필드를 없애고 파일·스위치 이름에서도 `context`를 뺐다(2026-12-21). 아래 표의 "현행"은 PR 55 기준이다. 이미 PR 55 DDL이 적용된 DB는 `control_overlays.sql`이 제자리 변환한다. (S, A)마다 위임 Principal을 하나 발급하고 MCP Overlay·Binding을 그 Principal로 옮기며, `secret_owner_id`를 S로 채운다.

| 영역 | 현행 | 변경 |
|---|---|---|
| DDL [`control_overlays.sql`](../sql/control_overlays.sql) | `context_agent_id`·`context_kind`, 대상 종류별 CHECK와 부분 유일 인덱스 | `control_overlays.sql`로 이름 변경, Agent 구분 컬럼 제거, `UNIQUE (tenant, principal, source)`, `control_principal_delegations` 추가, Binding Secret FK를 `secret_owner_id` 기준으로 |
| Agent 실행기 (Node·Python) | MCP 요청에 `via_agent`·`context_agent_id` 부여 | MCP 요청의 `principal`을 Resolve의 `tool_principal`로 덮어씀. Sub Agent는 자신의 Resolve 결과 사용 |
| mcp-invoke (Node·Python) | `via_agent`·`context_agent_id`를 Resolve로 전달 | `principal`만 전달 |
| Resolve (Rust sqlx·Recording, Node) | `context_key()`로 직접/경유 분기 | 위임 관계 조회 → §2.4 권한 → Principal 일치 Overlay 조회. Agent Resolve에서 `ensureDelegation` |
| Control Admin·개인 입력 API | `context_agent_id` 파라미터와 그 검증 · [`overlays.js`](../../services/control/overlays.js) | §7.2. Secret 사용처·삭제 검사에 위임 Principal 포함 · `overlays.js`로 이름 변경 |
| Admin UI Overlays | MCP 대상에 Agent 버전 선택 | Principal 선택(위임 Principal 발급 포함), 목록에 `S · via A` 표시 |
| Chat UI | `context_agent_id`로 저장·점검 | `?agent=`로 저장·점검. Draft 흐름 유지 |
| 이관 도구 [`overlay-migration.js`](../../services/control/overlay-migration.js) | `(principal, MCP, context_agent_id)` 매핑만 | §7.3의 직접 실행 이관 + 위임 Principal 매핑 · `overlay-migration.js`로 이름 변경 |
| 자체 테스트·스위치 | `context-postgres.selftest.cjs` · `AURA_CONTEXT_OVERLAY_TENANTS` | `overlay-postgres.selftest.cjs` · `AURA_OVERLAY_TENANTS` (§7.1) |

### 7.5 검증

격리 PostgreSQL에만 `AURA_TEST_PG` 연결 URI를 지정한다. [Overlay PostgreSQL 자체 테스트](../../services/control/overlay-postgres.selftest.cjs)(`AURA_SQLX_TEST=1`이면 Rust sqlx Resolve 포함)는 임시 스키마와 제한된 역할을 만들고 종료 시 정리한다. PR 55 형태의 제자리 변환, §7.3 이관(직접·위임 매핑, 모의 실행은 발급 없음), 위임 Principal별 Overlay 조회, Agent Resolve의 `tool_principal`, 위임 Principal의 Agent 실행 거부, 선언하지 않은 도구·비활성 Agent 경유 거부, 중첩 위임 거부, 위임 Principal ID 예약, Draft와 공유 Agent 입력, 사용 중 Secret 삭제 거부, 임시 GC의 위임 관계 정리, 플랫폼 MCP를 확인한다. 랩에서는 전환 전후에 `smoke-bundle-inputs-e2e.sh`와 `smoke-chat-self-service.sh`의 live 모드를 실행한다. 실제 이관 대상, 전환 시간과 복구 훈련 결과는 환경별로 기록한다.
