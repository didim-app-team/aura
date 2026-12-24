# 번들 정체성 — 이름 = 버전 묶음

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · #19 · #20 · §6.1.1.  
관련: [`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md)(바인딩은 MCP **이름** 기준) · [`chat-ui.md`](chat-ui.md)(빌더 · MCP 버전 고정).

**이 문서 범위:** 같은 이름의 `source_meta` 행들이 **같은 번들의 버전**이라는 것을 무엇으로 보장하는지, 새 버전이 이전 버전과 **입력 항목 계약**을 지키는지 등록 시 검사하는 규칙, 그리고 고정된 버전의 **retire를 막는** 규칙(§6).  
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
3. **입력 항목 계약은 버전을 넘지 않는다.** 바인딩 키가 `source_meta.id`(버전)라서 사용자 값은 그 버전의 `inputs` 정의에만 묶인다([`bundle-inputs-user-secrets.md`](bundle-inputs-user-secrets.md) §2). 새 버전이 같은 이름 항목의 `type`/`secret`/뜻을 바꿔도 옛 값이 따라가지 않으므로 등록 시 버전 간 비교는 하지 않는다(초기 구현의 `input_contract_changed`는 제거). 대가: 새 버전을 쓰는 에이전트를 처음 쓸 때 사용자가 다시 입력한다 — 미리 채우기 없음.
4. **runtime 변경은 허용한다 — 옮겨 가는 경우(port)만.** 같은 MCP를 python→nodejs로 옮기는 것은 같은 번들이다. resolve는 행마다 `runtime`을 읽으므로 실행은 깨지지 않는다. 런타임 변형을 **동시에** 유지할 거면 이름을 나눈다 — version 접미사(`1-nodejs`/`1-python`)로 런타임을 가르지 않는다. 플랫폼 스캐폴드 관례: python 변형은 이름 뒤 **`-py`**(`research-agent` ↔ `research-agent-py`).
5. **등록된 버전의 파일은 바뀌지 않는다**(pending·active·retired 모두). 내용을 고치려면 새 버전 번호로 올린다.
   - `POST /v1/bundles/presign`은 이미 있는 버전이면 주소를 주지 않고 `409 version_exists`를 돌려준다.
   - 올릴 경로는 서버가 정한다: 요청마다 새 `…/{kind}/{name}/{version}/{uuid}`. 등록(`POST /v1/sources`)은 그 버전에 발급된 형식의 경로만 받는다(`400 bundle_uri_invalid`).
   - 업로드 주소에는 `If-None-Match: *`가 서명돼 있다. 그 경로에 파일이 있으면 RustFS가 `412`로 거부한다. 클라이언트는 응답의 `headers`를 **그대로** 보내야 한다.
   - 올리고 등록하지 않은 파일은 남는다. object GC는 `refs/`만 다루므로 `bundles/`를 지우지 않는다.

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
| 이름 같고 type/secret/뜻 바뀜 | 허용. 바인딩이 버전 id 기준이라 새 버전 에이전트는 "입력 필요" — 옛 값이 들어가지 않는다 |
| 같은 MCP 새 버전으로 만든 에이전트 | 그 버전 id로 처음 한 번 다시 입력 (시크릿은 다시 고르기) |
| python→nodejs로 새 버전 (옮김) | 허용 (규칙 4) |
| nodejs·python 변형을 동시에 유지 | 이름을 나눈다 (`research-agent` · `research-agent-py`) |

---

## 3. 구현

| 위치 | 내용 |
|------|------|
| `services/control/bundle-identity.js` | `checkBundleIdentity({ kind, owner, prior })` — 순수 함수 · `name_taken` |
| `services/control/admin-http.js` `createSource` | INSERT와 같은 TX에서 `SELECT config FROM source_meta WHERE tenant_id AND kind AND name` → 검사 → INSERT |
| `services/chat-ui/src/lib/agent-name.ts` | `agentSlug(displayName)` · `agentDisplayName(source)` · `agentLabelByName(sources)` |
| `services/chat-ui` 빌더 (`CreateAgentModal`) | 첫 저장 시 slug 생성 · 같은 초안의 다음 버전은 같은 slug · `displayName` → `config.display_name` |
| `services/chat-ui` 표시 | Gallery 카드·히어로·검색·이름순 정렬(`acl-filters`) · 채팅 헤더 · History 사이드바 = 표시 이름 |
| `services/control/retire-dependents.js` | `dependsOn(config, target)` · `findRetireDependents({ target, agents, selfId })` · `retireBlocked({ dependents, force })` — 순수 함수 (§6) |
| `services/control/admin-http.js` `retireSource` | 대상 행 + 같은 테넌트 active 에이전트 조회 → (platform 행이면) 테넌트마다 TX로 조회 → `source_in_use` 또는 retire+audit |
| `services/admin-ui` Sources | `409 source_in_use` → 대화상자에 의존 에이전트 목록 · **Retire anyway**(`force: true`) |
| `services/chat-ui` 빌더 삭제 | `source_in_use` → "다른 에이전트가 서브에이전트로 쓰고 있어서 삭제할 수 없어요: …" (force 없음) |

동시성: 두 요청이 같은 새 이름으로 동시에 들어오면 둘 다 기존 행 없음으로 통과할 수 있다. 빌더 slug는 무작위 접미사라 실질적으로 겹치지 않고, 직접 등록은 관리자 경로라 lab 기준 허용(필요 시 `pg_advisory_xact_lock(hashtext(tenant||kind||name))`).

---

## 4. 오류 코드

| 코드 | HTTP | 위치 |
|------|------|------|
| `name_taken` | 409 | `/v1/sources` · 같은 이름 agent의 소유자가 다름 (`owner` 비노출) |
| `version_exists` | 409 | `/v1/bundles/presign` · `/v1/sources` · 이미 있는 버전. 새 버전 번호로 올린다 |
| `bundle_uri_not_allowed` | 400 | `/v1/bundles/presign` · 경로는 서버가 정한다 |
| `bundle_uri_invalid` | 400 | `/v1/bundles/presign` · `/v1/sources` · 그 버전에 발급된 형식의 경로가 아님 |
| `registration_admin_only` | 403 | `/v1/sources` · `/v1/sources/:id/activate` · 일반 사용자는 내장 agent(`aura:createAgent`)만 등록·활성화한다 |
| `source_in_use` | 409 | `/v1/sources/:id/retire` · active 에이전트가 그 버전을 고정 · body `dependents: [{ id, tenant_id, name, version, display_name }]` (§6) |

---

## 5. 남은 과제

| 과제 | 이유 |
|------|------|
| 테넌트↔platform 카탈로그 이름 가리기 | 바인딩은 버전 id 기준이라 섞이지 않는다(해결). 남는 것은 표시 — 같은 이름 카드 두 장을 사용자가 구분하기 어렵다 |
| 소유자 이관 | 에이전트 소유자가 떠나면 새 버전을 못 올린다 — Admin이 `owner_principal_id`를 바꾼 새 버전을 올리는 경로 |
| 기존 데이터 점검 | 규칙 이전에 생긴 "같은 이름 · 다른 소유자" agent 행 — 랩에서 찾아 rename(새 slug로 재등록) |
| 랩 `research-agent@1-python` | 규칙 4 이전 등록 — `research-agent-py@1`로 재등록 후 retire |
| retired 고정 버전 신호 | retire는 §6이 막지만 `force`·이전 데이터로 retired 버전을 고정한 에이전트는 남는다. `/v1/me/inputs/check`가 그 버전을 조용히 건너뜀(`selectActive`=active만) → `unavailable` 신호 필요 (#19) |
| retire 검사 동시성 | platform 행은 테넌트별 TX로 의존을 본 뒤 별도 TX로 retire한다 — 그 사이 새로 고정한 에이전트는 못 막는다(관리자 경로 · lab 허용) |

---

## 6. retire — 고정된 버전은 막는다

에이전트는 다른 번들을 **정확한 버전으로 고정**해 부른다(ARCHITECTURE §1 #19). 고정된 버전을 retire하면 그 에이전트는 실행 중에 깨진다 — MCP는 그 서버 툴 0개(`agent_invoke` list 실패 규칙), 서브에이전트는 `sub_agent_not_active`. 그래서 retire는 먼저 **누가 고정하고 있는지** 본다.

| retire 대상 | 고정으로 보는 참조 | 보는 범위 |
|---|---|---|
| `kind=mcp` `(name, version)` | `cfg.tools[]`의 `{ server: name, version }` (툴 단위 `{server, version, name}` 포함) | 같은 테넌트 |
| `kind=agent` `(name, version)` | `cfg.sub_agents[]`의 `{ name, version }` (자기 자신 제외) | 같은 테넌트 |
| platform 테넌트의 행 | 위와 같음 | **모든 테넌트** — 단, 그 테넌트에 같은 `(kind, name, version)` 행이 있으면 resolve가 그쪽을 고르므로 제외 |

- 세는 에이전트: `status=active` · `ephemeral=false`. 빌더 초안(ephemeral)은 갤러리에 없고 7일 뒤 GC되므로 막지 않는다. retired 에이전트도 세지 않는다.
- 버전 없는 옛 참조(`tools: ["notion"]`)는 특정 버전을 고정하지 않으므로 세지 않는다.
- 고정이 있으면 `409 source_in_use { dependents: [{ id, tenant_id, name, version, display_name }] }` — 아무것도 바꾸지 않는다. 검사 순서: `reason_required`(400) → `source_not_found`(404) → `status_not_active`(409) → `source_in_use`(409).
- **`force: true`** 는 관리자(principal 헤더 없음)만 쓴다. retire하고 audit `reason` 끝에 `[force: in use by a@1, b@2]`를 붙인다. Chat 셀프서비스(principal 헤더)는 `force`를 보내도 무시된다 — 남의 에이전트가 내 에이전트를 서브에이전트로 쓰면 그 사람(또는 관리자)이 먼저 정리한다.
- 정리 순서: 의존 에이전트를 새 버전(새 고정)으로 올리고 옛 에이전트 버전을 retire한 뒤, 고정이 풀린 버전을 retire한다.
