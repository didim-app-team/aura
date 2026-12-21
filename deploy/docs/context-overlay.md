# AURA Context 기반 Overlay 설계

**상태** A안 확정 · 공통 Overlay 없음 · 테넌트별 전환 지원. [Admin과 Chat의 에이전트 생성 원칙](../../ARCHITECTURE.md#aura-admin과-chat의-에이전트-생성-원칙)을 적용한다. 아래의 현행 동작과 목표 동작을 구분한다.

**결정** 같은 사람이 같은 MCP 버전을 쓰더라도 Agent마다 다른 계정과 설정을 선택할 수 있다. MCP 입력 명세는 MCP 버전에 두고, 실제 값은 실행 주체와 호출한 Agent 버전에 따라 구분한다. 하나의 Overlay에 여러 Binding을 저장한다. 사용자는 허용된 항목을 최초 등록하고, 이후 Binding 변경은 관리자가 담당한다.

## 1. 설계가 바뀐 이유

### 1.1 Bundle과 Overlay에서 개인 Binding까지

초기에는 Bundle에 함수와 기본 설정을 등록하고, 관리자가 특정 Principal의 `user_meta.config`를 덮어썼다. Principal은 사용자와 서비스 계정을 모두 포함한다. 사용자가 직접 Notion API Key를 연결하려면 입력 가능한 항목을 확인하고, 프로필에 등록한 Secret을 선택하고, 항목별로 연결을 해제할 수 있어야 했다. 이 요구를 위해 개인 Binding이 도입됐다.

두 기능이 병존하면서 같은 필드에 두 값이 생겼다. 예를 들어 관리자가 Bob의 Overlay에 timeout 60을 저장해도, MCP 실행기가 사용자 수정 가능 항목에서 Bob의 Binding 45를 선택하면 실제 실행값은 45다. 관리자가 Bob을 대신해 설정을 바꾸려면 어느 값을 수정해야 하는지 불명확했다.

### 1.2 왜 Overlay 하위에 Binding을 두는가

| 후보 | 장점 | 비용 |
|---|---|---|
| Overlay 한 행에 필드별 JSON 저장 | 한 번에 조회하고 복사하기 쉽다 | Secret 참조 무결성과 사용처 검색을 별도로 처리한다 |
| 필드마다 Overlay 한 행 저장 | 필드별 수정과 Secret 외래키를 지원한다 | 대상·권한 범위가 반복되고 묶음별 변경 이력을 따로 관리한다 |
| Overlay 한 개에 여러 Binding 저장 | 묶음의 대상과 변경 단위를 한 번 정의하고, 각 필드의 참조를 개별 관리한다 | 부모 생성, 중복 방지, 빈 묶음 처리와 조인이 필요하다 |

**선택 근거.** Bob이 두 Agent에 같은 Secret S1을 연결했다면 삭제 전에 두 사용처를 찾아야 한다. 두 관계형 후보 모두 Secret ID 조회와 외래키로 이를 지원한다. 여기에 관리자가 한 Agent의 접속 주소와 인증 정보를 함께 변경하는 경우를 고려했다. 두 값을 같은 Overlay ID와 Revision으로 검토하고 한 트랜잭션에서 확정하면 변경 도중 새 주소에 이전 인증 정보를 보내는 일을 막을 수 있다. 필드 단위 모델도 트랜잭션을 지원하지만 묶음 식별과 변경 이력은 별도로 설계해야 한다. 이 두 요구를 함께 충족하기 위해 부모와 자식 구조를 선택했다.

### 1.3 왜 Policy와 Configuration을 구분하지 않는가

처음에는 관리자 강제값을 해제하면 기존 사용자 값이 자동 복원되도록 두 계층을 검토했다. 최종 요구는 관리자가 특정 Principal의 실제 값을 직접 수정하는 것이다. Bob의 45를 관리자가 60으로 변경하면 저장값은 60이다. Bob은 등록된 값을 다시 바꿀 수 없다. 감사 이력에는 변경자와 변경 사실을 기록하며 Secret 평문은 남기지 않는다.

따라서 별도의 Policy Overlay, 전체 사용자 강제 정책, `DEFAULT / ENFORCED` 우선순위는 두지 않는다. 전체 계정에 값을 일괄 강제하거나 정책 해제 시 과거 값을 자동 복원하는 기능은 이번 범위에 포함하지 않는다.

### 1.4 왜 Agent Context가 필요한가

Bob이 주간보고서 Agent에서 회사 Notion을 쓰다가 개인일정 Agent에 개인 Notion을 연결한다. 두 Agent 모두 `notion@1.2`를 사용한다. 현행 키는 동일하므로 두 번째 저장이 회사 보고서의 인증 계정까지 바꿀 수 있다. 생성 화면을 취소해도 이미 저장한 MCP 설정은 남는다.

| 후보 | 판단 |
|---|---|
| Principal + MCP 버전 | 현재 흐름과 호환되지만 두 Agent의 설정을 분리할 수 없다 |
| Agent Overlay에 모든 MCP 입력 포함 | Chat의 표준 도구 목록에서는 가능하다. 임의의 ZIP 함수가 런타임에 선택하는 MCP까지 미리 열거하려면 별도 의존성 계약이 필요하다 |
| Principal + MCP 버전 + 호출 Agent 버전 | MCP 명세를 그대로 사용한다. 실제 호출 시 플랫폼이 아는 Agent ID로 설정을 분리할 수 있다 |

**A안(MCP 버전 기준 Overlay + Agent Context)을 확정한다.** MCP 호출 시점에 대상 버전과 직접 호출한 Agent 버전을 식별할 수 있다. 따라서 MCP 입력 명세는 해당 MCP에 두고 Agent별 설정을 분리할 수 있다. Admin은 임의의 Config 키를 쓰는 ZIP을 계속 등록할 수 있다. Chat 사용자는 기존 생성 화면에서 MCP를 선택하고 개인 값을 입력한다. 플랫폼은 `cfg.tools`를 모든 함수에 강제하지 않는다. 반대로 실행 문맥만으로 커스텀 함수가 호출할 모든 MCP를 미리 파악할 수도 없다. 표준 도구 목록의 버전 고정과 Retire 검사는 계속 유지한다.

## 2. 확정된 저장 단위 — 대상 Bundle 버전별 Overlay

MCP 설정은 MCP 버전을 대상으로 하는 Overlay에 저장하고 직접 호출한 Agent 버전을 Context로 둔다. Agent 하나가 Notion과 Slack을 호출하면 MCP별로 별도 Overlay를 가질 수 있다. Agent 자체 입력은 해당 Agent 버전의 Overlay에 둔다. Agent당 하나의 Overlay에서 모든 MCP를 Binding으로 구분하는 B안은 채택하지 않는다.

| 객체 | 책임과 주요 필드 |
|---|---|
| Bundle Version | `source_meta.id`로 특정 버전을 식별한다. Config 기본값, 입력 명세, 사용자 최초 입력 허용 여부를 가진다 |
| Principal | 실행 설정의 귀속 대상이다. 변경을 수행한 관리자와 구분한다 |
| Overlay | `id, tenant_id, principal_id, source_meta_id, context_agent_id, revision, created_by, updated_by` |
| Binding | `overlay_id, input_name, source_type, value, secret_id`. 일반 값 또는 허가된 Secret 참조 중 하나를 가진다 |
| Secret | 소유자와 사용 권한을 관리한다. 기존 개인 Secret과 관리자 공용 참조의 권한 경계를 유지한다 |

**Principal 공통 Overlay는 두지 않는다.** 대상은 입력 명세를 제공하는 Bundle 버전이다. 대상 종류에 따라 다음 조합당 Overlay를 최대 하나만 허용한다.

| 대상 | 유일성 기준 | `context_agent_id` |
|---|---|---|
| Agent 자체 | 테넌트 + Principal + Agent 버전 | 반드시 NULL. 대상 자체가 Agent를 식별한다 |
| MCP | 테넌트 + Principal + MCP 버전 + 직접 호출한 Agent 버전 | 해당 Agent 버전의 `source_meta.id` 필수 |

Context에는 이름, 채팅 세션 ID, run ID를 사용하지 않는다.

| Principal | 대상 버전 | Context | Binding 예시 |
|---|---|---|---|
| Bob | weekly-report@3 | NULL | language = ko |
| Bob | notion@1.2 | weekly-report@3 | api_key → S1, page = weekly |
| Bob | notion@1.2 | personal-schedule@1 | api_key → S2, page = personal |
| svc-report | notion@1.2 | weekly-report@3 | api_key → S3, page = nightly |

- 일반적인 SQL 유일성 제약에서 NULL 중복이 생기지 않도록 NULL 동등 비교 또는 조건별 고유 인덱스를 사용한다. Binding은 `(overlay_id, input_name)`으로 유일하다.
- 저장 시 대상 종류와 Context의 조합을 검증한다. Agent에 Context를 지정하거나 MCP에 Context를 누락하면 거부한다. MCP의 Context가 실제 Agent 버전인지 확인한다.
- 같은 Agent에서 같은 MCP 버전의 여러 Tool은 설정을 공유한다. 같은 버전을 두 계정으로 동시에 연결하려면 추가 식별자가 필요하며 이번 범위에서 제외한다.
- 첫 저장 시 Overlay와 Binding을 함께 생성한다. 같은 요청 범위의 변경은 Revision 검사 후 원자적으로 저장한다. 마지막 Binding을 지우면 설정이 없는 상태로 처리한다. Overlay 삭제는 하위 Binding만 정리하며 Secret 원본은 유지한다.

## 3. 등록과 실행

### Admin

1. 개발자는 ZIP과 함께 `config.defaults.json`, `config.schema.json`을 제공할 수 있다. 기존 자유 형식 Config와 플랫폼 기본 Agent도 지원한다.
2. 관리자는 등록 시 입력 명세와 기본값을 확인하고 필드별 `user_editable`을 결정한다. ZIP의 제안값은 관리자가 검토한다. 별도 `Allow admin policy` 항목은 두지 않는다.
3. 등록 시 형식·명세·타입을 검증한다. `required=true`이고 유효한 기본값·공용 참조가 없으며 `user_editable=false`이면 **관리자 사후 할당**으로 판단한다. 별도 체크박스 없이 등록을 허용하고 관리자 설정 필요 상태를 표시한다. 선택 항목의 미설정은 허용한다.
4. 등록 후 `PENDING`은 사용 승인 대기 상태다. Overlay는 활성화 전후 모두 등록·수정할 수 있다. `ACTIVE` 전환은 개별 계정의 Overlay 존재 여부와 분리한다. 실행 시에는 실제 필수값과 권한을 다시 확인한다.
5. 관리자는 사용자와 서비스 계정의 Overlay를 생성하고 권한 범위에서 Binding을 추가·수정·삭제한다. 기존 Binding의 작성자와 무관하게 같은 규칙을 적용한다. MCP 설정은 Agent 버전을 확보한 뒤 해당 Context에 등록한다. 같은 Secret을 여러 Agent에서 사용하려면 각 Overlay에 참조를 연결한다.

### Chat

전환 전 [McpInputsPanel](../../services/chat-ui/src/components/McpInputsPanel.tsx)은 MCP ID로 개인 설정을 즉시 저장한다. [CreateAgentModal](../../services/chat-ui/src/components/CreateAgentModal.tsx)은 적용·테스트·배포 시 임시 Agent를 확보한다. 따라서 최초 입력 시 Agent ID가 없고 프롬프트 수정 후에는 ID가 바뀔 수 있다.

1. 기존 화면에서 선택한 MCP별 입력값과 Secret ID를 Draft에 보관한다. 생성 중 기존 개인 Binding을 변경하지 않는다. 새 Secret 원본 등록은 별도 작업이다.
2. 적용·테스트·배포 시 임시 Agent 버전을 확보하고, 선택된 MCP 버전별로 해당 Context에 Binding을 저장한다. 저장에 실패하면 잘못된 설정으로 테스트나 배포를 진행하지 않는다.
3. 배포 전 Draft는 수정할 수 있다. 적용 후 입력이 바뀌면 테스트용 임시 설정에도 반영한다. 임시 버전이 바뀌면 남은 MCP의 호환 가능한 입력과 Secret 사용 권한을 재검증한다. 관리자 지정값이나 배포된 설정을 Draft 저장으로 덮어쓰지 않는다.
4. 배포 후 사용자는 Overlay를 직접 관리할 수 없다. 공유받은 Agent는 기존 채팅 전 점검에서 본인에게 필요한 **미등록 필수 항목 중 사용자 입력이 허용된 항목**만 최초 등록한다. 이미 적용 가능한 설정은 재입력받지 않는다. 관리자가 제공해야 하는 값이 없으면 실행을 차단한다. 동시에 등록할 때도 서버는 기존 Binding 덮어쓰기를 거부한다.
5. **사용 가능한 최신 Active 버전만 표시한다.** Principal별로 Active 상태와 ACL을 확인하고 관리자 전용 필수값을 공급할 수 없는 버전을 제외한다. 사용자가 직접 채울 수 있는 필수값 누락은 제외 사유가 아니다. 남은 버전 중 동일 Bundle별 `created_at`이 가장 최근인 하나를 선택한다. 동률은 안정적인 보조 키로 정렬한다. 버전 문자열이나 활성화 날짜로 고르지 않는다. 기존 연결 버전은 그대로 유지한다.
6. 생성 취소와 Agent 삭제는 기존 임시 버전 정리 및 Retire 흐름을 따른다. 다른 Agent의 설정과 Secret 원본은 유지한다.

### Secret 삭제와 교체

하나의 Binding이라도 참조하면 일반 삭제를 차단하고 조회 권한이 있는 사용처를 안내한다. 일반 사용자는 강제 삭제로 Binding을 우회 해제할 수 없다. Secret ID를 유지한 값 교체는 허용하며, 같은 원본을 참조하는 모든 연결에 반영된다.

### Runtime

1. 최초 실행 Principal을 유지하고 **MCP를 직접 호출한 Agent 버전**을 Context로 사용한다. A → B → MCP라면 B다. 플랫폼이 실행 문맥에서 이를 부여하고 사용자 입력이나 ZIP 함수가 전달한 임의의 ID는 신뢰하지 않는다.
2. Control은 호출자 테넌트와 접근 권한, 실제 MCP 버전을 확인한 뒤 정확히 일치하는 Overlay를 조회한다. 사전 점검·상세 화면·실행은 같은 조회 규칙을 사용한다. Agent 경유 요청에서 Context가 빠지면 거부한다. Agent 없이 MCP를 직접 실행하는 경우에는 개인 Overlay를 조회하지 않고 Bundle 기본값과 허가된 공용 참조만 사용한다.
3. 필드별로 **해당 Binding → Bundle 기본값 또는 등록된 공용 참조 → 미설정** 순서로 결정한다. `false`와 `0`은 값이다. 선택된 Secret이 폐기되거나 사용 권한이 없으면 다른 인증 정보로 대체하지 않고 실행을 차단한다.
4. `user_editable`은 사용자 최초 입력 허용 여부다. 기존 Binding의 수정·삭제 권한을 부여하지 않는다. 설정 관리 권한과 Secret 사용 권한을 독립적으로 검사한다. Secret 평문은 실행 직전에만 해석하며 Draft, 감사 로그, Agent 정의에 기록하지 않는다.

Context 전달 대상은 플랫폼이 중개하는 MCP 호출이다. ZIP 함수의 외부 API 직접 호출에는 이 계약을 적용할 수 없다. 동적 MCP 호출에서 설정이 없으면 필요한 항목을 반환하며 다른 Agent의 설정을 찾지 않는다.

## 4. 구현 전환 기준

| 현재 경로 | 전환 작업 |
|---|---|
| [개인 설정 API](../../services/control/inputs-admin.js) | MCP ID 단독 조회·저장과 누락값 검사에 검증된 Agent Context를 추가한다. 사용자 최초 등록 권한과 관리자 대리 변경 권한을 분리한다 |
| [Agent 호출](../../services/agent-invoke/nodejs/handler.js) → [MCP 실행](../../services/mcp-invoke/nodejs/handler.js) | 플랫폼 호출 경로와 Resolve 요청까지 Context를 전달한다. Node.js와 Python에 같은 사례를 적용한다 |
| [Control 조회](../../services/control/src/pooler_select.rs) 및 [기존 DDL](../sql/control_user_secrets.sql) | 기존 `user_meta`와 개인 Binding을 대조한다. 값이 충돌하면 현행 적용값과 변경 영향을 확인하고 이관한다. 플랫폼 공용 MCP도 호출자 테넌트에 설정을 저장한다 |
| [기존 입력 설계](bundle-inputs-user-secrets.md) | MCP 버전만 저장된 과거 행에서는 원래 사용하려던 Agent를 알아낼 수 없다. 사용처와 권한을 확인하기 전 모든 Agent에 개인 Secret을 일괄 복제하지 않는다 |

## 5. 수용 시나리오

| 검증 상황 | 기대 결과 |
|---|---|
| Bob이 동일 MCP 버전을 쓰는 두 Agent에 S1과 S2를 각각 연결 | 한쪽을 수정·삭제해도 다른 쪽의 실제 호출 계정이 유지된다 |
| 생성 중 Secret 선택 후 취소, 테스트 후 프롬프트 수정 및 재배포 | 기존 Agent에 영향이 없고 호환되는 설정은 재입력 없이 유지된다 |
| Alice가 만든 Agent를 Bob과 서비스 계정이 실행 | 각자 설정만 사용한다. 미설정 시 제작자 또는 다른 Agent의 개인 Secret을 사용하지 않는다 |
| 관리자가 Bob의 timeout을 45에서 60으로 수정 | 다음 실행에 60이 적용되고 Bob이 기존 값을 덮어쓰거나 삭제하려는 요청은 거부된다 |
| 표준 tools 키가 없는 ZIP이 플랫폼 MCP 호출 함수를 사용 | ZIP 등록이 가능하고 실제 호출 Agent의 Context로 설정을 조회한다 |
| Context 위조, 권한 없는 Secret, 필수값 누락 | 해당 호출을 차단하고 원인을 구분한다. 유효하지 않은 참조에 다른 값을 적용하지 않는다 |
| 신규 Agent의 MCP 선택 시 v2의 관리자 필수값이 없고 v1은 사용 가능 | v1을 표시한다. 다른 Agent에 등록한 v2 Binding은 신규 선택 조건을 충족하지 않는다 |
| MCP에 NULL Context 또는 Agent 자체에 비어 있지 않은 Context로 Overlay 등록 | 두 요청 모두 거부한다 |
| 같은 Principal이 동일한 Agent 버전에 자체 설정을 두 번 등록 | NULL이어도 중복 Overlay를 만들지 않는다 |
| A가 B를 통해 MCP를 호출 | B 단독 실행과 같은 Context를 사용하고 실행자는 최초 Principal을 유지한다 |
| 공유 Agent의 최초 입력과 Secret 삭제 | 누락된 허용 필드만 최초 저장한다. 사용 중인 Secret은 삭제할 수 없고 ID를 유지한 교체는 가능하다 |

## 6. 공통 Overlay를 두지 않는 이유와 운영 영향

Agent별 Binding이 같은 필드를 두고 충돌하거나, 관리자가 한 번 연결한 인증 정보가 미래의 Agent에 자동 전달되는 일을 막는다. 번들에 등록된 기본값과 공용 Secret 참조는 기존대로 사용할 수 있다.

- **신규 Agent 생성** — 관리자만 제공할 수 있는 MCP 필수값이 Bundle에 없으면 해당 버전을 Chat의 신규 선택 목록에서 제외한다. 아직 없는 Agent에 설정을 사전 등록할 수 없다.
- **기존 Agent와 서비스 계정** — 관리자가 대상 Agent 버전을 지정해 필요한 필드만 등록한다. 예를 들어 회사 Notion Key를 연결한 뒤 사용자가 공유 Agent의 누락된 필수 페이지 ID를 최초 입력할 수 있다. 다른 Agent에는 별도의 연결이 필요하다.
- **기존 데이터** — Context가 없는 과거 MCP Binding은 이관 대상이다. 독립 실행이나 새 Agent의 기본값으로 사용하지 않는다.

## 7. 전환과 운영

### 적용 범위

- 전환 단위는 테넌트다. Control Admin과 Resolve가 같은 ConfigMap `aura-context-overlays`의 `tenants` 값을 환경 변수 `AURA_CONTEXT_OVERLAY_TENANTS`로 읽는다. 쉼표로 구분한 테넌트 UUID 목록이며 최초 설치 기본값은 비어 있다. 설정 변경은 두 Deployment를 모두 재시작해야 반영된다.
- 전환한 테넌트는 Agent 호출 시 `via_agent=true`와 `context_agent_id`를 내부 RPC로 전달한다. Agent 실행기가 전달값을 직접 만든다. MCP 및 Resolve 내부 RPC는 플랫폼 서비스만 호출할 수 있어야 한다. 이 필드는 외부 호출자 인증 수단이 아니다.
- 사용자 입력 GET에서 Context를 생략하면 생성용 명세만 반환한다. PUT은 Agent 버전 ID가 필수다. 관리자 PUT은 생성 시 revision 0, 수정 시 목록의 revision을 사용한다. 새 값은 `bindings`에 보내고 명시적 null은 해당 필드를 제거한다. 삭제는 같은 Context와 revision 및 사유가 필요하다.
- 최신 버전은 `created_at DESC, id DESC`로 정한다. 기존 Agent의 도구는 목록 요청에 `context_agent_id`를 주어 고정 버전을 조회한다. 배포한 Agent의 새 버전에는 과거 설정을 자동 복제하지 않는다. 생성 중에는 선택을 유지한 MCP 버전의 Draft만 다시 검증해 저장한다.
- 일반 Retire는 실행을 차단하고 이력을 보존한다. 관리자는 남은 연결을 삭제할 수 있다. 임시 Source GC는 해당 ID를 대상으로 하거나 Context로 쓰는 Overlay를 같은 트랜잭션에서 정리한다. Secret 원본은 남는다.

### 이관 절차

1. 기존 DDL 다음에 [추가 DDL](../sql/control_context_overlays.sql)을 적용한다. Control과 두 언어의 Agent·MCP 실행기, UI를 전환 전 모드로 먼저 배포한다.
2. Control의 PostgreSQL 연결 환경에서 [이관 도구](../../services/control/context-migration.js)를 실행한다. `node services/control/context-migration.js TENANT_UUID`는 값 없이 건수와 충돌만 출력한다. RLS가 적용되는 계정과 `AURA_ACL_ENFORCE=1`을 사용한다.
3. 실제 사용처를 확인한 MCP만 JSON 배열로 지정한다. 각 행은 `principal_id`, `source_meta_id`, `context_agent_id`, `input_names`로 구성한다. Overlay 하나의 필드를 한 행에 모은다. `node services/control/context-migration.js TENANT_UUID reviewed.json`으로 검증한다. 기존 `user_meta` 구성, 충돌, 미확인 Context, 권한이 없는 참조는 관리자가 재설정하거나 재입력을 받는다. 모든 사용처에 개인 Secret을 복제하지 않는다.
4. 대상 테넌트의 쓰기와 실행을 중지하고 변경분을 다시 검증한다. 같은 명령에 `--apply`를 붙이면 검토된 건을 Overlay별로 커밋한다. 일부 실패 시 이미 생성된 행을 확인하고 남은 매핑만 다시 실행한다. 기존 행은 덮어쓰지 않는다. 누락된 기존 설정이 공용 키 사용으로 바뀌는지 확인하기 전에는 전환하지 않는다.
5. ConfigMap에 대상 UUID를 추가하고 두 Deployment의 모든 Pod가 같은 목록을 읽는지 확인한다. 격리된 검증 호출로 A와 B의 참조 ID와 상태, ACL 회수, 공유 Agent 최초 입력을 비교한 후 트래픽을 재개한다. 이전 경로와 신규 경로를 섞어 실행하지 않는다.
6. 신규 사용자 쓰기 전에는 목록에서 UUID를 빼고 양쪽을 함께 재시작해 복귀한다. 신규 쓰기 후에는 실행과 쓰기를 차단하고 신규 데이터를 보존한 상태로 호환 버전을 복구한다. 기존 테이블 정리는 별도 작업이다.

### 검증

격리 PostgreSQL에만 `AURA_TEST_PG` 연결 URI를 지정한다. `AURA_SQLX_TEST=1 node services/control/context-postgres.selftest.cjs`는 임시 스키마와 제한된 역할을 만들고 종료 시 정리한다. 테스트 실행 계정은 역할과 스키마 생성 권한이 필요하다. 랩에서는 전환 전후에 `smoke-bundle-inputs-e2e.sh`와 `smoke-chat-self-service.sh`의 live 모드를 실행한다. 실제 이관 대상, 전환 시간과 복구 훈련 결과는 환경별로 기록한다.
