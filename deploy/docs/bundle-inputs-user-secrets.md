# 번들 입력 항목 · 개인 시크릿 · 바인딩

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #11 · #12 · §6.1 · §9.2.  
선행: [`secrets-k8s-ref.md`](secrets-k8s-ref.md) (K8s Secret SoR · etcd at-rest · Admin write-only) · [`svc-control-resolve.md`](svc-control-resolve.md) (resolve wire) · [`tenant-bundle-scaffold.md`](tenant-bundle-scaffold.md) (`config.defaults.json`).  
ACL: [`chat-identity-acl.md`](chat-identity-acl.md) · Chat: [`chat-ui.md`](chat-ui.md) · [`chat-self-service.md`](chat-self-service.md).

**이 문서 범위:** 번들(agent·MCP · 모든 런타임)이 필요로 하는 **입력 항목 선언**(`source_meta.inputs`) · 관리자 값(공통 값·공통 시크릿) · 사용자 프로필 **시크릿 관리** · 사용자 **바인딩**(내 값/내 시크릿을 MCP 항목에 연결) · 실행 시 값 선택 규칙 · 오버레이(`user_meta`) 축소.  
**Non-goals (1차):** agent·custom 번들의 시크릿 항목·사용자 값(§1.2 — 실행기 값 선택 후속) · OAuth 연결 · `mcp_endpoint` 헤더 주입 · `any_of`/그룹/조건부 항목 · 에이전트별 바인딩 덮어쓰기 · global MCP에 테넌트별 공통 키 · 새 값 스토어(OpenBao 등) · 시크릿 값 재조회.

---

## 0. 개념 요약

| 개념 | 무엇 | 주인 | 저장 | 보이는 곳 |
|------|------|------|------|-----------|
| **입력 항목** (`inputs`) | "이 MCP가 필요로 하는 값" 선언 — 이름·설명·type·시크릿 여부·필수·**사용자 입력 허용** | 번들(관리자) | `source_meta.inputs` | Admin 번들 등록 · Chat 빌더 |
| **관리자 값** | 항목의 기본/공통 값 | 번들(관리자) | 일반=`source_meta.config` · 시크릿=`source_meta.secret_refs` → K8s Secret | Admin 번들 등록 (시크릿은 "등록됨"만) |
| **개인 시크릿** | 사용자가 프로필에 등록한 비밀 값 하나 | 사용자 | `control_user_secrets`(메타) + K8s Secret(값) | Chat 프로필 "시크릿 관리" |
| **개인 오버레이 항목** | "내가 이 MCP의 이 항목에 쓸 값/시크릿" | 사용자 | `user_meta`(헤더) + `user_meta_items` | Chat 빌더 MCP 선택 · 프로필 |
| **에이전트** | 이름·지시문·모델·MCP 목록 | 만든 사람(공유 가능) | `source_meta`(kind=agent) | 갤러리 — **시크릿·값 없음**(MCP별 `overlay_id` 참조만) |
| 오버레이 (`user_meta` + `user_meta_items`) | 키 단위 값·시크릿 ref 덮어쓰기 + 공개 범위 | 관리자 · 사용자(개인) | `user_meta` · `user_meta_items` | Admin 전체 · Chat은 본인 개인 오버레이 (§9) |

핵심 원칙:

1. **번들은 선언 + 관리자 값**, **사용자 값은 사용자 소유**, **에이전트에는 아무 값도 없다.**
2. 실행 시 값은 **호출한 사람**(채팅하는 principal)의 바인딩으로 고른다. 공유 에이전트를 B가 쓰면 B의 바인딩을 쓴다.
3. 사용자가 바꿀 수 있는 항목은 관리자가 **"사용자 입력 허용"을 켠 것만**이다(기본 꺼짐).

---

## 1. 입력 항목 선언 (`source_meta.inputs`)

```json
[
  { "name": "api_base", "label": "API 주소", "type": "url",
    "required": true, "user_editable": false },
  { "name": "notion_token", "label": "Notion 통합 토큰", "type": "string", "secret": true,
    "description": "Notion → 설정 → 통합에서 발급한 토큰",
    "help_url": "https://www.notion.so/my-integrations",
    "required": true, "user_editable": true,
    "validate": { "pattern": "^(secret_|ntn_)" } },
  { "name": "root_page_id", "label": "기본 페이지 ID", "type": "string",
    "required": false, "user_editable": true }
]
```

| 속성 | 필수 | 의미 |
|------|------|------|
| `name` | ✔ | factory가 받는 키. `^[a-z][a-z0-9_]{0,62}$` · 번들 내 유일 |
| `label` · `description` · `help_url` · `placeholder` | | 폼 표시 |
| `type` | ✔ | `string` · `number` · `boolean` · `select` · `url` · `multiline` |
| `options` | `select`면 ✔ | 선택지 |
| `secret` | | 기본 `false`. `true`면 값은 K8s Secret에만 · 마스킹 · `default` 금지 · `type`은 `string`/`multiline`만 |
| `required` | | 기본 `false`. 실행 시 최종 값이 없으면 `inputs_required` |
| `user_editable` | | 기본 **`false`**. `true`인 항목만 Chat에 입력칸이 생기고 사용자 바인딩을 받는다 |
| `validate` | | `pattern` · `min` · `max` · `max_length` — 관리자 값·사용자 값 **저장 시 서버 검사** |

### 1.1 관리자 값 × 사용자 입력 허용 → 동작

| 관리자 값 | `user_editable` | 동작 |
|-----------|-----------------|------|
| 있음 | `false` | 관리자 값만. 사용자 입력칸 없음 (예: `api_base` — 사용자가 바꾸면 호출을 자기 서버로 돌릴 수 있어 잠근다) |
| 있음 | `true` | 관리자 값이 기본 · 사용자가 원하면 자기 값/시크릿으로 덮어씀 |
| 없음 | `true` | 사용자가 채움 · `required`면 필수 |
| 없음 | `false` | `required`면 **활성화 거부**(`inputs_admin_value_missing`) · 아니면 빈 값 |

"누가 채우나"를 따로 두지 않는다 — 관리자 값 유무와 `user_editable`로 결정된다.

### 1.2 kind · 런타임별 허용 범위

항목 **정의**(`label` · `description` · `type` · `required` · `validate` · 관리자 값)는 모든 kind·런타임에서 쓴다 — 등록 검사와 activate 차단은 control-admin이 하므로 실행기와 무관하다. 관리자 값은 그대로 `cfg`로 전달된다.  
**`secret` · `user_editable`** 은 실행 시점에 값을 골라 주는 실행기가 있어야 의미가 있다. 지금은 플랫폼 `mcp-invoke`만 고른다(§4.2).

| kind × runtime | 항목 정의 | `secret` · `user_editable` |
|----------------|-----------|----------------------------|
| mcp × nodejs·python (streamableHttp 포함) | ✔ | ✔ |
| mcp × custom | ✔ | ✘ |
| agent × nodejs·python·custom | ✔ | ✘ |

✘ 조합에 `secret` / `user_editable` 항목이나 `secret_refs`가 오면 `/v1/sources`는 `400 inputs_capability_unsupported { inputs }`. 표는 `services/control/testdata/inputs-schema.cases.json` `capabilities`(서버·Admin UI 공용). 후속: `agent-invoke` 값 선택 · custom Function 값 전달 계약.

### 1.2 저장 위치 (불변 행 + rotate)

- `inputs`·`config`·`secret_refs`는 `source_meta` 행과 함께 **등록 시점**에 쓴다(행은 불변). 정의를 바꾸려면 새 버전을 등록한다.
- 시크릿 관리자 값은 Secret **값**만 rotate하면 되므로 버전이 필요 없다(`PUT /v1/secrets/{name}` 기존 경로 · rotated 이벤트).
- 새 버전 등록 시 Admin UI는 이전 버전의 `inputs`·`config`·`secret_refs`를 미리 채운다(기존 Copy-from 흐름 확장).
- `inputs`는 `config`에 넣지 않는다 — 정의가 `cfg`로 병합돼 factory·Chat에 흘러가지 않게.
- **바인딩은 버전(`source_meta.id`)마다 독립:** 입력 정의(`inputs`)와 사용자 값이 같은 버전 행에 묶인다. 그래서 새 버전이 같은 이름 항목의 `type`·`secret`·`validate`·뜻을 바꿔도 옛 값이 들어가지 않고, 버전 사이 항목 계약 비교는 하지 않는다. 새 버전을 쓰는 에이전트를 처음 쓸 때 사용자가 다시 입력한다(**미리 채우기 없음** · 시크릿은 다시 고르기만). 이름 = 번들 묶음은 [`bundle-identity.md`](bundle-identity.md).

### 1.3 번들 파일 (미리 채우기 전용)

- zip 루트 **`config.schema.json`**(선택) = `inputs`와 같은 형태. Admin UI가 업로드 시 읽어 항목 편집기를 **미리 채운다**.
- 기존 **`config.defaults.json`**(평평한 값 맵)은 그대로 두고 관리자 값(일반 항목) 미리 채우기에 쓴다. 두 파일을 섞지 않는다(기존 번들 호환).
- **정본은 관리자가 저장한 `source_meta.inputs`**다. 실행 시 zip의 스키마를 읽지 않는다. zip이 없는 MCP(`mcp_endpoint`)는 UI에서 직접 정의한다.
- 스캐폴드(`scaffolds/mcp-*`)에 `config.schema.json` 예시를 추가한다(Naver: `client_id`·`client_secret` secret).

---

## 2. DDL (`control_meta.sql` · ensure)

```sql
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS inputs      JSONB;  -- 항목 선언 · 값 없음
ALTER TABLE source_meta ADD COLUMN IF NOT EXISTS secret_refs JSONB;  -- { "<input>": "k8s:secret/aura-mcp-secrets/<name>#<key>" }

-- 사용자 프로필 시크릿 (메타만 · 값은 K8s Secret)
CREATE TABLE IF NOT EXISTS control_user_secrets (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  principal_id  TEXT NOT NULL,
  name          TEXT NOT NULL,          -- 표시 이름 (사용자 지정 · 예: "내 Notion 토큰")
  description   TEXT,
  k8s_name      TEXT NOT NULL,          -- 서버 파생 · 클라이언트 비노출
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, principal_id, name)
);

-- 사용자 개인 항목은 user_meta(헤더) + user_meta_items(키·값)에 저장 (§9 · ARCHITECTURE §6.1.1)
-- control_input_bindings 는 제거됨 (ensure SQL 은 테이블을 지우지 않음 · 옛 클러스터는 값을 옮긴 뒤 수동 DROP)
-- control_user_secrets · user_meta_items 모두 ENABLE + FORCE RLS · tenant_id = current_setting('app.tenant_id')
```

- 오버레이는 **버전 id(`source_meta.id`) 기준**이다. 에이전트는 MCP 버전을 고정하므로(ARCHITECTURE §1 #19) 새 MCP 버전은 새로 만든 에이전트에만 들어가고, 기존 에이전트는 옛 id의 오버레이(`overlay_id`)를 그대로 쓴다. 관리자가 새 버전을 activate해도 기존 오버레이는 변하지 않고 복사도 없다.
- platform 카탈로그 MCP id와 테넌트 MCP id는 다르므로, 같은 이름이어도 오버레이가 섞이지 않는다.
- `ON DELETE RESTRICT`: `user_meta_items.user_secret_id`에 쓰이는 시크릿은 바로 지우지 못한다 — 삭제 API가 사용처를 보여 주고 `force=true`일 때 해당 항목도 함께 지운다(§5.1).

---

## 3. 저장 · 전달

### 3.1 K8s Secret

| 용도 | ns | 이름 | 키 | 라벨 |
|------|----|------|----|------|
| 관리자 공통 값 | `aura-mcp-secrets` | 관리자 지정(기존 규칙) | 항목별 키(한 Secret에 여러 키 허용) | `aura.secret/managed=true` · `aura.secret/scope=shared` · `aura.secret/tenant` |
| 개인 시크릿 | `aura-mcp-secrets` | `aus-<hex(sha256(tenant|principal|id))[0:24]>` (서버 파생) | **`value` 하나** (시크릿 1개 = 값 1개) | `scope=personal` · `tenant` · `principal-hash` |
| 레거시 | `default` | 기존 | 기존 | 기존 (`k8s:secret/<name>` 마운트 경로 유지) |

### 3.2 Ref 형식

```text
k8s:secret/<name>                # 기존 · ns=default · Fission 마운트 · 맵 전체
k8s:secret/<ns>/<name>           # 신규 · ns 허용 목록(aura-mcp-secrets) · K8s API · 맵 전체
k8s:secret/<ns>/<name>#<key>     # 신규 · 키 하나
```

### 3.3 읽기 경로

- 개인 시크릿은 사용자가 만들 때마다 생기므로 Fission `spec.secrets` 마운트(이름 사전 나열)로 받을 수 없다. **mcp-invoke(Node·Python · async·RPC 4종)가 `aura-mcp-secrets` ns secrets `get`만** 받아 K8s API로 읽는다(`list`·`watch` 없음).
- 실제 주체: Fission 런타임 컨테이너에는 SA 토큰이 마운트되지 않는다(fetcher 사이드카만 받음). 그래서 전용 SA **`aura-mcp-input-reader`**(ns `default` · `aura-mcp-secrets` secrets `get`만)의 토큰 Secret `aura-mcp-input-reader-token`을 mcp-invoke Function 4종의 `spec.secrets`로 마운트하고, 리더는 `/secrets/default/aura-mcp-input-reader-token/{token,ca.crt}`를 쓴다(`AURA_INPUT_SECRETS_TOKEN_DIR`로 바꿀 수 있음 · 없으면 파드 SA 경로). `fission-fetcher`에는 권한을 주지 않는다 — [`deploy/k8s/mcp-input-secrets/`](../k8s/mcp-input-secrets/).
- **알려진 위험:** 서명된 테넌트 번들 코드는 mcp-invoke와 같은 프로세스에서 돌므로 마운트된 리더 토큰을 읽을 수 있다 — 같은 읽기 권한을 갖는다(다른 사용자의 `aus-*`를 이름만 알면 GET 가능 · 이름은 해시라 추측은 어렵다). 지금의 마운트 Secret도 같은 모델이다. 후속: 호출자 ref만 내주는 브로커 또는 요청 단위 토큰.
- 프로세스 캐시: ref별 TTL ≤ 60s(`select-inputs` reader). 로테이션/revoke는 `aura.events.control.secrets.rotated`로 즉시 무효화한다([`nats-mtls-secrets.md`](nats-mtls-secrets.md)).
- 값은 메모리에서만 다루고 로그·스팬·스트림 프레임·DLQ에 남기지 않는다(`maskSecrets`).
- ref가 하나도 없으면 K8s API·캐시를 건너뛴다 — 시크릿 없는 랩에서 ns/RBAC이 없어도 실패하지 않는다.

---

## 4. resolve · 실행

### 4.1 resolve wire 추가 (`control.resolve.done`)

| 필드 | 출처 | 비고 |
|------|------|------|
| `inputs` | `source_meta.inputs` | nullable · 값 없음 |
| `secret_refs` | `source_meta.secret_refs` | 관리자 시크릿 ref |
| `cfg` | `source.config` ⊕ `user_meta_items.value` (1-depth · `overlay_id` 지정 시) | 오버레이 우선 |
| `secret_refs` | `source.secret_refs` ⊕ `user_meta_items`(`user_secret_id`→`k8s:secret/aura-mcp-secrets/<k8s_name>#value` · `secret_ref` 그대로) | 끊긴 개인 시크릿은 `aus-missing` |

- 요청은 선택적 `overlay_id`를 받는다(§9.2). 미지정이면 `user_meta`를 조회하지 않고 번들 기본값만 쓴다. `bindings` · 최상위 `secrets_ref`는 wire에서 제거됐다.
- 평문 시크릿 금지 유지(`secrets_plaintext_forbidden`). 오버레이는 `overlay_id` + 오버레이 공개 범위 검사를 통과한 것만 병합되므로 남의 `private` 오버레이 ref는 resolve 결과에 들어올 수 없다.
- Rust `pooler_select.rs` · JS `resolve.js` parity 테스트: `services/control/testdata/resolve-overlay-items.cases.json`.

### 4.2 값 선택 (mcp-invoke · Node/Python 동일)

```text
if inputs == null:                       # 레거시 번들
    factory(cfg, materialize(secrets_ref))   # 현행 그대로
for item in inputs:
    # resolve가 이미 오버레이 항목을 cfg / secret_refs에 병합해 둔다 (overlay 우선)
    v = item.secret ? secret_refs[item.name] : cfg[item.name]   # 없으면 none
    if item.required and v is none: missing += item.name
    item.secret ? secrets[item.name] = materialize(v) : cfg[item.name] = v
missing → 422 inputs_required { inputs: [...] }
factory(cfg, secrets)
```

| 상황 | 결과 |
|------|------|
| `inputs` NULL (기존 번들) | 현행 동작 · 마이그레이션 없음 |
| 항목 0개 / 값 모두 없음 · 필수 없음 | `factory(cfg, null)` · K8s 호출 없음 |
| `overlay_id` 지정 · 항목 있음 | 오버레이 값 (관리자 값 무시) |
| 오버레이 없음/미지정 · 관리자 값 있음 | 관리자 값 |
| 둘 다 없음 · `required` | `inputs_required` (빠진 이름 목록) |
| **사용자 시크릿 ref가 끊김** | `secrets_personal_unresolved` — 관리자 값으로 **넘어가지 않는다**(사용자 의도 우선) |
| 관리자 시크릿 ref가 끊김 | `secrets_unresolved` (설정 오류를 숨기지 않음) |

- 시크릿 항목은 `secrets` 맵, 일반 항목은 `cfg`로 간다. factory 시그니처 `(cfg, secrets)`는 그대로.
- `inputs_required`·`secrets_personal_unresolved`는 MCP 도구 오류로 에이전트에 돌아가고, Chat 도구 카드에 "Notion 토큰을 등록하세요"처럼 항목 label로 보인다.

---

## 5. HTTP (control-admin)

### 5.1 Chat 셀프서비스 (principal 본인만 · principal은 `verify_principal` 헤더에서만)

| Method | Path | 내용 |
|--------|------|------|
| `GET` | `/v1/me/secrets` | `{ items: [{ id, name, description, updated_at, used_by: [{ overlay_id, source_meta_id, kind, source_name, key }] }] }` · 값 없음 · Chat은 이름별로 묶어 표시 |
| `POST` | `/v1/me/secrets` | `{ name, description?, value }` → K8s Secret 생성 + 메타 행 · audit `secret.personal.create` |
| `PUT` | `/v1/me/secrets/{id}` | `{ name?, description?, value? }` · `value` 있으면 rotate(반영은 mcp-invoke 캐시 TTL ≤ 60s) |
| `DELETE` | `/v1/me/secrets/{id}?force=` | 오버레이 항목에 쓰이면 `409 secret_in_use { used_by }` · `force=true`면 해당 `user_meta_items` 함께 삭제 |
| `GET` | `/v1/me/inputs/{source_id}` | 그 버전(`source_meta.id` · 자기 테넌트 또는 platform `global` · active)의 `user_editable` 항목별 `{ overlay_id, items: [{ …item, admin_value_set, binding: { user_secret_id \| value } \| null }] }` (관리자 시크릿 값 없음 · 있음/없음만 · `overlay_id`=내 개인 오버레이 · 없으면 `null`) |
| `PUT` | `/v1/me/inputs/{source_id}` | `{ items: { "<input>": { user_secret_id } \| { value } \| null } }` · null=해제 · 내 개인 오버레이(`private`)를 만들거나 갱신하고 `overlay_id` 반환 · 검사 아래 |
| `GET` | `/v1/me/inputs/check?agent=<name>&version=<v>` | 에이전트 `cfg`의 MCP 목록 기준 **채팅 전 점검** → `{ missing: [{ server, version, source_id, input, label }] }` · `cfg.tools[].overlay_id`가 있으면 그 오버레이(공개 범위 통과 시) 기준, 없으면 번들 관리자 값만 |

`PUT /v1/me/inputs` 서버 검사:

- 대상 버전을 볼 권한(ACL) · 그 버전(active)의 `inputs`에 그 항목이 있고 **`user_editable=true`** (아니면 `403 input_not_editable`) · 선언 밖 항목은 `400 input_unknown`.
- `secret` 항목은 `user_secret_id`만 · 그 시크릿의 `principal_id = 나` (아니면 `403 secret_forbidden`). 일반 항목은 `value`만 · `type`/`validate` 검사.

### 5.2 Admin

| Method | Path | 변경 |
|--------|------|------|
| `POST` | `/v1/sources` | body에 `inputs?` · `secret_refs?` · 스키마 검사 · `secret_refs` 키 ⊆ secret 항목 · 일반 항목 관리자 값은 `config[name]` · agent 소유자 비교(`name_taken`) — [`bundle-identity.md`](bundle-identity.md) |
| `POST` | `/v1/sources/{id}/activate` | `required && !user_editable && 관리자 값 없음` → `422 inputs_admin_value_missing { inputs }` |
| `PUT` | `/v1/secrets/{name}` | body `scope: "shared"` → ns `aura-mcp-secrets` · 라벨 `scope=shared`·`tenant` · 응답 ref는 `k8s:secret/aura-mcp-secrets/<name>` · 같은 이름이 다른 테넌트/개인이면 `403 secret_forbidden` · `scope` 없으면 기존(ns default) |
| `GET` | `/v1/secrets?scope=shared` | 내 테넌트 공통(shared)만 나열 · 개인 시크릿은 Admin 목록·값 모두 비노출 · `scope` 없으면 기존 목록 |
| `GET`·`PUT`·`DELETE` | `/v1/sources/{id}/overlays[/{principal}]` | `user_meta` 헤더(`visibility`·`owner_principal`·`group_id`) + `user_meta_items`. PUT body `{ visibility?, group_id?, config?, secret_refs?, items? }` — `config`/`secret_refs`는 키별 항목으로 풀려 저장, `items`는 `{ key: { value } \| { user_secret_id } \| { secret_ref } \| null }`. `visibility=group`은 `group_id` 필수(`400 group_id_required`) · 단일 `secrets_ref`는 `400 legacy_secrets_ref_removed` · 공통 시크릿 ref는 내 테넌트 shared만 (§9) |

RBAC: control-admin SA → `aura-mcp-secrets` secrets get/create/update/patch/delete · mcp-invoke SA → get.

---

## 6. UI

### 6.1 Admin — 번들 등록 (모든 kind · 런타임)

- **Config 표 하나**: 행마다 키 · 값이 기본이고, **Details**를 펼치면 라벨 · 설명 · type · 필수 · 시크릿 · **사용자 입력 허용** · 검사 규칙.
  - 설명·type·체크가 하나도 없는 행 = 일반 `config`. 하나라도 있으면 입력 항목(`inputs`)이 되고 값은 관리자 값이다.
  - 일반 항목의 관리자 값 → `config`. 시크릿 항목의 관리자 값 → 공통 Secret 선택(combobox) 또는 즉석 Create(write-only) → `secret_refs`.
  - type `auto`(기본)는 값에서 추론(number/boolean/string). JSON 값(객체·배열)은 항목으로 만들 수 없다.
  - 시크릿 · 사용자 입력 허용 체크는 §1.2 ✘ 조합에서 비활성 + 이유 표시.
- zip 업로드 시 `config.schema.json`으로 항목을, `config.defaults.json`으로 값을 미리 채운다.
- 활성화 전 검사 결과(관리자 값이 필요한 항목)를 폼에 표시한다.

### 6.2 Chat — 프로필 "시크릿 관리"

- 목록: 이름 · 설명 · 수정 시각 · **사용처**(MCP·항목). 값은 보이지 않는다.
- 추가 · 값 교체(rotate) · 이름 변경 · 삭제(사용처가 있으면 확인 후 바인딩 함께 해제).

### 6.3 Chat — 에이전트 빌더 MCP 선택

- MCP를 고르면 `user_editable` 항목만 펼친다.
  - 시크릿 항목: **내 시크릿 드롭다운** + "새 시크릿 만들기"(프로필과 같은 API) + "관리자 기본값 사용"(관리자 값이 있을 때).
  - 일반 항목: type별 입력 · placeholder · 관리자 기본값 표시.
  - 상태 뱃지: `관리자 값 사용` / `내 값 사용` / (`required`이고 둘 다 없음) `입력 필요`.
- 저장 대상은 **내 바인딩**(`PUT /v1/me/inputs/{source_id}` · 고른 MCP 버전 id) — 에이전트 `cfg`에는 MCP 목록만 들어간다. 같은 MCP **같은 버전**을 쓰는 내 다른 에이전트에도 적용된다.
- `입력 필요`가 남아 있어도 publish는 막지 않는다(공유받는 사람은 자기 바인딩을 쓰므로) — 경고만.

### 6.4 Chat — 채팅 시작 전

- 에이전트를 열 때 `GET /v1/me/inputs/check`로 빠진 필수 항목을 확인하고, 있으면 "이 에이전트는 Notion 토큰이 필요해요" 패널에서 바로 바인딩하게 한다. 실행 중 `inputs_required`는 최후 방어선.

---

## 7. 시나리오 — 사용자가 Notion MCP로 에이전트 생성

1. **관리자**가 Notion MCP 번들 등록: `api_base`(관리자 값 · 잠금) · `notion_token`(secret · 필수 · 사용자 입력 허용 · 관리자 값 없음) · `root_page_id`(선택 · 사용자 입력 허용). 활성화 검사 통과 · ACL로 공개.
2. **사용자 A** 프로필 → 시크릿 관리에서 "내 Notion 토큰" 등록 → K8s Secret `aus-…` + 메타 행.
3. A가 빌더에서 Notion 선택 → `notion_token`에 "내 Notion 토큰" 선택, `root_page_id` 입력 → A의 개인 오버레이(`user_meta` 1행 + `user_meta_items` 2행, `private`).
4. A가 에이전트 publish → `source_meta`(agent) cfg = `{ …, tools: [{ server: "notion", version, overlay_id }] }` — 시크릿·값 없음.
5. A가 채팅 → mcp-invoke가 `overlay_id`로 resolve → 오버레이(A의 ref · 값)가 병합된 `secret_refs`/`cfg` → `factory({ api_base, root_page_id, … }, { notion_token })`.
6. A가 에이전트를 B에게 공유 → B가 열면 채팅 전 점검이 "Notion 토큰 필요" → B가 자기 시크릿으로 오버레이를 만들어 연결. 오버레이 없이 호출되면 `inputs_required`. A의 `private` 오버레이는 B가 쓸 수 없다(`acl_denied`).

---

## 8. 감사 · 관측 · 삭제

| 이벤트 | `control_audit.action` | `resource_id` |
|--------|------------------------|---------------|
| 공통 시크릿 upsert | `secret.upsert` (기존) | Secret 이름 |
| 개인 시크릿 생성/교체/이름 변경/삭제 | `secret.personal.create` · `.rotate` · `.update` · `.delete` | `control_user_secrets.id` |
| 오버레이 항목 변경 | `overlay.item.upsert` · `.delete` | `<overlay_id>/<key>` |
| 오버레이 헤더 upsert/삭제(Admin) | `overlay.upsert` · `overlay.delete` | `<source_id>:<principal>` |

- 값·ref는 audit·OTel attribute에 넣지 않는다.
- `compliance.erase`는 승인 24시간 뒤 작업자(삭제 권한만 가진 SA `aura-compliance-erase`)가 개인 시크릿의 K8s 값 → 그것을 쓰는 `user_meta_items` → `control_user_secrets` 행 순으로 지운다. `user_meta`(자산 설정)는 지우지 않고 잔여로 보고한다([`compliance-erase.md`](compliance-erase.md)).

---

## 9. 오버레이(`user_meta` + `user_meta_items`) 통합 설계 (2026-12-21 확정 · 서버 구현 완료 · Chat/Admin UI 연동 진행)

기존에는 오버레이(`user_meta.config` JSONB 통째 저장 + `secrets_ref`)와 사용자 바인딩(`control_input_bindings`)이 이원화돼 있었다. 이를 **오버레이 헤더(`user_meta`) + 하위 키·값(`user_meta_items`)** 단일 구조로 통합한다.

### 9.1 구조 및 제거·전환 범위 (2026-12-21 결정)

**배경**:
- `user_meta.config`(JSONB 전체 교체)는 개별 키 변경·감사가 어렵고, 그 문제를 풀려고 따로 만든 `control_input_bindings`는 사용자 전용으로 분리돼 구조가 겹쳤다.
- Aura가 여러 업체·협력사 번들과 에이전트 빌더를 통합 운영하려면 번들 위에 옵션·시크릿 참조를 키 단위로 얹고, 공개 범위로 호출 권한을 제어하는 공식 오버레이 층이 필요하다.

**확정 스키마 (`ARCHITECTURE.md` §6.1.1 정본)**:
1. **부모 `user_meta` (오버레이 헤더 · 공개 범위)**:
   - 유지: `id`(UUID PK), `tenant_id`, `source_meta_id`(FK → `source_meta.id`), `principal_id`(사용자·그룹·업체·프리셋 구분 키), `updated_at`, `UNIQUE (source_meta_id, principal_id)`
   - 추가: `visibility` (`'private'` 기본 \| `'group'` \| `'tenant'`), `owner_principal`, `group_id` (FK → `control_groups.id`)
   - 삭제: `config` (JSONB 통째 저장), `secrets_ref` (단일 TEXT)
2. **자식 `user_meta_items` (항목별 키·값 · 시크릿 참조)**:
   - PK: `(overlay_id, key)` (`overlay_id` → `user_meta.id ON DELETE CASCADE`), `tenant_id` (FORCE RLS)
   - 값 컬럼(배타 1개): 일반 `value JSONB` \| 개인 시크릿 `user_secret_id UUID REFERENCES control_user_secrets(id) ON DELETE RESTRICT` \| 공통 시크릿 `secret_ref TEXT` (`k8s:secret/aura-mcp-secrets/…`)
3. **제거 대상**:
   - `control_input_bindings` 테이블 및 `/v1/me/inputs`의 바인딩 전용 분기, resolve 응답의 `bindings` 필드 → `user_meta` + `user_meta_items`로 일원화(`secret_in_use` 보호는 `user_meta_items.user_secret_id` FK가 그대로 승계).

### 9.2 실행 시 조회 · 권한 검사 규칙 (`agent → MCP(+overlay)`)

에이전트 `cfg.tools[]`는 `{ server, version, overlay_id? }` 형태로 MCP와 선택적 오버레이를 가리킨다.

| 경우 | resolve 동작 | 권한 검사 (`acl_gate`) | 값 선택 |
|------|--------------|------------------------|---------|
| **`overlay_id` 미지정** | `user_meta` 조회 생략 (`user = null`) | 번들(`source_meta` / `control_source_acl`) 공개 범위만 검사 (`acl_denied`) | 번들 기본값(`source_meta.config` · `secret_refs`)만 사용 |
| **`overlay_id` 지정** | `user_meta`(`id = overlay_id`, `source_meta_id = source.id`) + `user_meta_items` 조회 (불일치/미존재 시 `overlay_not_found`) | ① 번들 공개 범위 통과 **AND** ② 오버레이 `visibility`(`private`=`owner_principal == caller`, `group`=`group_id ∈ caller_groups`, `tenant`=동일 테넌트) 통과 (실패 시 `acl_denied`) | `user_meta_items`가 번들 기본값을 키 단위로 덮어씀 (`secrets_personal_unresolved` · `inputs_required` 규칙 동일 유지) |

### 9.3 Chat 빌더 연결 (구현)

- 빌더의 MCP 카드(`McpInputsPanel`)가 `GET/PUT /v1/me/inputs/{source_id}`의 `overlay_id`(내 개인 오버레이)를 받아 `cfg.tools[] = { server, version, overlay_id? }`에 넣는다(`buildToolRefs`). 오버레이 id가 바뀌면 폼 지문이 달라져 새 ephemeral 버전으로 배포된다.
- **제약:** 개인 오버레이는 `private`이라 에이전트를 다른 사용자에게 공유하면 그 사용자의 resolve는 `acl_denied`가 된다. 공유 에이전트에는 `group`/`tenant` 오버레이를 쓰거나 `overlay_id` 없이 번들 기본값을 쓴다. 공유 사용자가 자기 값을 쓰는 경로는 후속(예: 채팅 시작 시 호출자 오버레이 선택).

---

## 10. 오류 코드

| 코드 | HTTP | 위치 |
|------|------|------|
| `inputs_required` | 422 | mcp-invoke · 필수 항목 최종 값 없음 (`inputs: [...]`) |
| `secrets_personal_unresolved` | 422 | mcp-invoke · 사용자 시크릿 ref 끊김 (관리자 값으로 폴백 안 함) |
| `secrets_unresolved` | 422 | 관리자/레거시 Secret 없음 (기존) |
| `secrets_ref_unsupported` | 422 | 허용 ns 밖 · 형식 오류 |
| `inputs_admin_value_missing` | 422 | activate · 잠긴 필수 항목에 관리자 값 없음 |
| `inputs_schema_invalid` | 400 | `/v1/sources` · `inputs` 스키마 위반 |
| `inputs_capability_unsupported` | 400 | `/v1/sources` · §1.2 ✘ 조합에 `secret`/`user_editable`/`secret_refs` (`inputs: [...]`) |
| `input_not_editable` | 403 | `/v1/me/inputs` · `user_editable=false` |
| `input_unknown` | 400 | `/v1/me/inputs` · 선언 밖 항목 |
| `input_value_invalid` | 400 | type/`validate` 위반 |
| `secret_forbidden` | 403 | 남의 시크릿 바인딩 |
| `secret_in_use` | 409 | 사용 중인 개인 시크릿 삭제 (`used_by`) |
| `secret_ref_missing` · `secret_ref_key_missing` | 400 | `/v1/sources` · `secret_refs`가 없는 공통 Secret/키를 가리킴 |
| `legacy_secrets_ref_removed` | 400 | 오버레이 PUT에 단일 `secrets_ref` (제거됨 · `secret_refs`/`items` 사용) |
| `group_id_required` | 400 | 오버레이 `visibility=group`에 `group_id` 없음 |
| `overlay_not_found` · `acl_denied` | 404/403 | resolve · `overlay_id` 미존재 / 오버레이 공개 범위 불통과 |
| `name_taken` | 409 | `/v1/sources` · 같은 이름 agent의 소유자가 다름 — [`bundle-identity.md`](bundle-identity.md) |

---

## 11. 구현 순서 (TDD)

1. DDL ensure(`source_meta.inputs`·`secret_refs` · `control_user_secrets` · `user_meta_items` · RLS) + `inputs` 스키마 검사 모듈(Node·Rust 공유 픽스처).
2. resolve(Rust/JS) `inputs`·`secret_refs`·`overlay_id` 병합 + parity.
3. `secrets-resolver`(Node/Python): `k8s:secret/<ns>/<name>[#key]` · K8s API 읽기 · TTL 캐시 · 값 선택 함수(§4.2).
4. `mcp-invoke` 4종 적용 · RBAC(전용 리더 SA `aura-mcp-input-reader` get + 토큰 Secret 마운트) · ns `aura-mcp-secrets` 매니페스트([`deploy/k8s/mcp-input-secrets/`](../k8s/mcp-input-secrets/)).
5. control-admin: `/v1/me/secrets` · `/v1/me/inputs` · check · `/v1/sources` 확장 · activate 검사 · audit (rotated 이벤트=후속 · TTL로 반영).
6. Admin UI 입력 항목 편집기 + `config.schema.json` 미리 채우기 · 스캐폴드 예시.
7. Chat UI 프로필 시크릿 관리 · 빌더 MCP 항목 · 채팅 전 점검 · 도구 카드 오류 문구.
8. 랩 E2E: 관리자 값만 → `overlay_id` 지정 시 개인 오버레이 우선 → 해제 후 관리자 값 → 공유 에이전트 B는 B 바인딩/`inputs_required` → 시크릿 삭제 409/force.

랩 E2E: `bash deploy/scripts/smoke-bundle-inputs-e2e.sh` (2026-12-16 랩 PASS · control-admin/resolve는 카나리로 검증) — 활성화 거부 → 관리자 값 → `overlay_id` 개인 오버레이 우선 → 남의 private 오버레이 `acl_denied` → 다른 사용자=관리자 값 → 남의 시크릿 403 → 삭제 409/force 후 관리자 값 → `inputs_required` → 채팅 전 점검(테스트 MCP는 값 대신 지문만 반환). 버전별 바인딩(`OK_BINDING_PER_VERSION`)도 확인한다. 실행이 끝나면(실패해도) 그 실행이 만든 `e2e-*-<run>` 행·시크릿·번들 파일을 지운다 — 남기려면 `SMOKE_KEEP_DATA=1`.

검증(오프라인): `bash deploy/scripts/check-bundle-inputs.sh` — 문서·DDL·매니페스트·아카이브·스캐폴드 스키마 + control/resolver/mcp-invoke/Admin UI/Chat UI 단위 테스트.
