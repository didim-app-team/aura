# 번들 정체성 — 이름 = 버전 묶음

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · #19 · #20 · §6.1.1.  
관련: [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md)(바인딩은 MCP **이름** 기준) · [`chat-ui.md`](chat-ui.md)(빌더 · MCP 버전 고정).

**이 문서 범위:** 같은 이름의 `source_meta` 행들이 **같은 번들의 버전**이라는 것을 무엇으로 보장하는지, 그리고 새 버전이 이전 버전과 **입력 항목 계약**을 지키는지 등록 시 검사하는 규칙.  
**Non-goals:** 별도 `bundle_id`(계보 id) 컬럼 · 번들 rename · 테넌트↔platform 카탈로그 이름 가리기(§5 남은 과제).

---

## 1. 문제

`source_meta`는 **버전 하나 = 행 하나**다(`id` = 행마다 새 UUID · `UNIQUE (tenant_id, kind, name, version)`). 그래서 **개별 버전**은 언제나 하나로 정해지고 그 행의 `runtime`·`config`로 무엇인지 알 수 있다. 하지만 **어느 행들이 같은 번들(버전 묶음)인지**를 적어 두는 곳이 없다. 시스템은 이름이 같으면 무조건 한 묶음으로 본다.

| 현상 | 예 |
|------|-----|
| 다른 번들이 같은 이름으로 섞임 | 같은 테넌트의 두 사람이 빌더에서 각자 "회의록 도우미"를 만든다. 빌더 version=`0.0.1-<timestamp>`라 `409 version_exists`가 나지 않고, 소유자·프롬프트·도구가 다른 두 에이전트가 한 이름의 v1·v2가 된다 |
| 이름 기준 조회가 남의 행을 고름 | `findVisibleSource`는 version 없이 이름으로 **최신 행**을 고른 뒤 ACL을 본다 → 최신이 남의 private 에이전트면 내 에이전트가 있는데도 `null` |
| 바인딩이 엉뚱한 번들로 이어짐 | 바인딩 키 = (principal, kind, **이름**, 항목). 이름이 같은 다른 번들의 같은 항목 이름에 기존 값이 들어간다 |
| 같은 번들의 새 버전이 항목 뜻을 바꿈 | v1 `token: string` → v3 `token: secret`. 버전 고정(#19)된 v1 에이전트와 v3 에이전트가 같은 바인딩 값을 받는다 |

---

## 2. 규칙

1. **이름 = 버전 묶음.** `(tenant_id, kind, name)`은 번들 하나에 속한다. 같은 이름으로 새 행을 만드는 것은 **그 번들의 새 버전을 올리는 것**뿐이다.
2. **새 버전은 그 번들의 소유자만 올린다.**
   - `kind=agent`: 소유자 = `config.owner_principal_id`(없으면 테넌트 소유 = `null`). 같은 이름의 기존 행과 소유자가 다르면 **`409 name_taken`**.
   - `kind=mcp`: 소유자 = **테넌트**. 테넌트 관리자는 누구나 같은 MCP의 새 버전을 올린다(검사 없음).
   - retired · ephemeral 행도 묶음에 포함한다(이름은 회수하지 않는다).
3. **같은 번들 안에서 항목 이름이 같으면 뜻도 같다. 뜻이 바뀌면 이름을 바꾼다.**
   - 기계 검사: 새 `inputs`의 각 항목을 **같은 이름의 모든 과거 버전**(retired 포함 — 바인딩은 버전보다 오래 산다)의 같은 이름 항목과 비교해 `type` 또는 `secret`이 다르면 **`400 input_contract_changed { inputs }`**.
   - 직전 버전만 보지 않는다: v1 `token: string` → v2 삭제 → v3 `token: secret`도 거부.
   - 뜻만 바뀌는 경우(형식 동일)는 기계가 알 수 없다 → **작성 규칙**(API 필드 이름을 재사용하지 않는 관례와 같음). 스캐폴드·Admin UI 안내에 명시.
   - 항목 삭제·추가·`required`/`user_editable`/`label`/`validate` 변경은 허용.
4. **runtime 변경은 허용한다 — 옮겨 가는 경우(port)만.** 같은 MCP를 python→nodejs로 옮기는 것은 같은 번들이다. resolve는 행마다 `runtime`을 읽으므로 실행은 깨지지 않는다. 런타임 변형을 **동시에** 유지할 거면 이름을 나눈다 — version 접미사(`1-nodejs`/`1-python`)로 런타임을 가르지 않는다. 플랫폼 스캐폴드 관례: python 변형은 이름 뒤 **`-py`**(`research-agent` ↔ `research-agent-py`).

### 2.1 빌더 — 표시 이름과 식별자 분리

규칙 2를 에이전트에 그대로 걸면 "회의록 도우미" 같은 표시 이름을 테넌트에서 한 사람만 쓰게 된다. 그래서 빌더는:

- `name` = 자동 생성 **slug**(`<표시 이름 ASCII 조각>-<8자 hex>` · 조각이 없으면 `agent-<8자 hex>`). 생성 시 한 번 정하고, 같은 에이전트의 새 버전은 같은 slug로 올린다.
- `config.display_name` = 사용자가 입력한 이름(겹쳐도 됨). Gallery·채팅 헤더·History는 `display_name ?? name`을 보여 준다.
- `config`에 들어가므로 불변 행 규칙(§6.1.1)과 충돌하지 않는다 — 이름을 바꾸려면 새 버전.

### 2.2 시나리오

| 시나리오 | 결과 |
|---|---|
| 두 사람이 같은 표시 이름으로 에이전트 생성 | slug가 달라 서로 다른 번들. 둘 다 정상 |
| 남의 에이전트 이름(slug)으로 직접 `POST /v1/sources` | `409 name_taken` |
| MCP v2에서 항목 사라짐 | 허용. v1에 고정된 에이전트는 계속 그 값을 받는다 |
| 항목 이름 바뀜(`api_key`→`token`) | 허용. v2 에이전트는 "입력 필요" — 잘못된 값이 들어가지 않는다 |
| 이름 같고 type/secret 바뀜 | `400 input_contract_changed` — 이름을 바꿔야 한다 |
| 이름·형식 같고 뜻만 바뀜 | 작성 규칙 위반. 기계로는 못 막는다 |
| 버전마다 다른 값이 필요 | 지원 안 함 — 다른 값이 필요하다는 것 자체가 이름을 바꿔야 한다는 신호 |
| python→nodejs로 새 버전 (옮김) | 허용 (규칙 4) |
| nodejs·python 변형을 동시에 유지 | 이름을 나눈다 (`research-agent` · `research-agent-py`) |

---

## 3. 구현

| 위치 | 내용 |
|------|------|
| `services/control/bundle-identity.js` | `checkBundleIdentity(kind, owner, inputs, priorRows)` — 순수 함수 · `name_taken` / `input_contract_changed` |
| `services/control/admin-http.js` `createSource` | INSERT와 같은 TX에서 `SELECT config, inputs FROM source_meta WHERE tenant_id AND kind AND name` → 검사 → INSERT |
| `services/chat-ui/src/lib/agent-name.ts` | `agentSlug(displayName)` · `agentDisplayName(source)` · `agentLabelByName(sources)` |
| `services/chat-ui` 빌더 (`CreateAgentModal`) | 첫 저장 시 slug 생성 · 같은 초안의 다음 버전은 같은 slug · `displayName` → `config.display_name` |
| `services/chat-ui` 표시 | Gallery 카드·히어로·검색·이름순 정렬(`acl-filters`) · 채팅 헤더 · History 사이드바 = 표시 이름 |

동시성: 두 요청이 같은 새 이름으로 동시에 들어오면 둘 다 기존 행 없음으로 통과할 수 있다. 빌더 slug는 무작위 접미사라 실질적으로 겹치지 않고, 직접 등록은 관리자 경로라 lab 기준 허용(필요 시 `pg_advisory_xact_lock(hashtext(tenant||kind||name))`).

---

## 4. 오류 코드

| 코드 | HTTP | 위치 |
|------|------|------|
| `name_taken` | 409 | `/v1/sources` · 같은 이름 agent의 소유자가 다름 (`owner` 비노출) |
| `input_contract_changed` | 400 | `/v1/sources` · 과거 버전의 같은 이름 항목과 `type`/`secret` 다름 (`inputs: [...]`) |

---

## 5. 남은 과제

| 과제 | 이유 |
|------|------|
| 테넌트↔platform 카탈로그 이름 가리기 | 테넌트 mcp `A`와 platform mcp `A`는 다른 번들인데 바인딩 키에 소유 테넌트가 없다. (a) platform에 있는 이름을 테넌트가 못 쓰게 하거나 (b) 바인딩 키에 소유 테넌트 추가 — 미결정 |
| 소유자 이관 | 에이전트 소유자가 떠나면 새 버전을 못 올린다 — Admin이 `owner_principal_id`를 바꾼 새 버전을 올리는 경로 |
| 기존 데이터 점검 | 규칙 이전에 생긴 "같은 이름 · 다른 소유자" agent 행 — 랩에서 찾아 rename(새 slug로 재등록) |
| 랩 `research-agent@1-python` | 규칙 4 이전 등록 — `research-agent-py@1`로 재등록 후 retire |
| 고정 버전 retire 시 점검 | `/v1/me/inputs/check`가 retired 고정 버전을 조용히 건너뜀(`selectActive`=active만) → `unavailable` 신호 필요 (#19) |
