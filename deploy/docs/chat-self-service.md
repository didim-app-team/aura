# Chat 셀프서비스 (프로필 · 공개범위 · 내 agent)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · ACL: [`chat-identity-acl.md`](chat-identity-acl.md) · AuthN: [`chat-authn-edge.md`](chat-authn-edge.md) · Chat: [`chat-ui.md`](chat-ui.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql) (`control_principals` · `control_groups` · `control_source_acl`).  
구현: [`../../services/control/self-service.js`](../../services/control/self-service.js) · UI [`../../services/chat-ui/src/lib/self-service.ts`](../../services/chat-ui/src/lib/self-service.ts).

**이 문서 범위:** Chat 유저가 **자기 프로필·소속 그룹 조회** · **내 agent 공개범위/retire** · **헤더 유저/로그아웃** · **`mode=local` 본인 비밀번호 변경**.  
**Non-goals:** Admin 유저/그룹 CRUD UI · 그룹 join/leave · 벨 알림 · oidc IdP UI · MCP grant 편집 · 셀프 가입 · 이메일 비밀번호 재설정.

---

## 경계

| 동작 | 누가 | API |
|------|------|-----|
| 프로필 조회/표시명 | 본인 | `GET/PATCH /v1/me` |
| 내 그룹 목록 | 본인 | `GET /v1/me/groups` |
| agent 등록 | 본인 소유로 · 내장 `aura:createAgent`만 | `POST /v1/sources` |
| 초안 활성화·게시 | **owner**만 · 내장 agent만 활성화 | `POST /v1/sources/:id/activate` · `…/publish` |
| 공개범위 | **owner**만 | `PUT /v1/sources/:id/visibility` |
| retire | **owner**만 (principal 헤더 시) | `POST /v1/sources/:id/retire` |
| agent·MCP 상세 | 공개 범위 안의 사용자와 owner · 그 밖은 404 | `GET /v1/sources/:id` |
| Overlay 조회 | 본인 것만 | `GET /v1/sources/:id/overlays` |
| 로그아웃 | SPA | 세션 클리어 · `local`→Login · `oidc`→`oauth2_path` |
| 세션 만료 | SPA | JWT `exp` 경과(타이머·재오픈 시 검사) 또는 인증 호출 401(`invalid_credentials` 제외) → 토스트 대신 **"세션이 만료되어 로그아웃되었습니다. 다시 로그인하시겠습니까?"** 다이얼로그 · 다시 로그인: `local`→토큰만 클리어 후 Login(현재 스레드 유지·만료 배너) · `oidc`→`oauth2_path` |
| 비밀번호 변경 | 본인 · `mode=local`만 | `POST /auth/password` (`current_password`·`new_password`) · JWT |

쓰기 소유: **`svc-control`**. Owner = `control_source_acl.owner_principal` 또는 `config.owner_principal_id`. 사용자가 등록하면 owner는 항상 본인이다. owner가 없는 agent와 MCP는 ops만 바꾼다. 번들 파일 업로드·등록, 외부 주소를 쓰는 등록, 코드 번들 활성화도 ops만 한다(`403 registration_admin_only`). 검사 코드: [`source-access.js`](../../services/control/source-access.js).

---

## Chat API (live)

| 동작 | Method · Path | 비고 |
|------|---------------|------|
| me | `GET /v1/me` | `{ principal: { principal_id, display_name, email? } }` · 없으면 upsert stub |
| patch me | `PATCH /v1/me` | `{ display_name }` |
| my groups | `GET /v1/me/groups` | `{ groups: [{ id, name }] }` |
| visibility | `PUT /v1/sources/:id/visibility` | `{ visibility, group_id? }` · agent only · owner · `private\|group\|tenant`(+`public` alias) · **`global` 거부** |
| retire | `POST /v1/sources/:id/retire` | `{ reason }` · principal 있으면 owner 검사 · 다른 active 에이전트가 서브에이전트로 고정하면 `409 source_in_use { dependents }`(셀프서비스는 `force` 불가 — [`bundle-identity.md`](bundle-identity.md) §6) |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

`GET /v1/sources` 목록은 config 전문 대신 `visibility` · `owner_principal_id` · `goal` · `display_name` 요약 필드를 노출한다. agent 행에는 `icon`(허용 목록의 값일 때만)과 `replaces`(대체한 이전 버전 id 목록)도 싣는다.

UI 위치: 아이콘·공개범위 변경·retire(삭제)는 갤러리 카드가 아니라 채팅 헤더 ⋮ → **에이전트 설정**(빌더 편집 모드)에서 owner만 한다. 삭제는 확인 다이얼로그를 거친다. 빌더에서 이어 쓰는 내 초안은 «초안» 카드로 연 빌더 상단 «삭제»에서 지우고, 아이콘·공개범위는 그 빌더에서 바꿔 새 버전으로 적용한다([`chat-ui.md`](chat-ui.md) «빌더 종료와 초안 이어쓰기»).

---

## 게시 후 아이콘 변경

`config`는 불변이므로 같은 slug의 새 버전을 만든다. 순서: `POST /v1/sources`(`inherit_from`) → `POST …/activate` → 이전 버전 `POST …/retire`.

`POST /v1/sources`의 선택 필드 `inherit_from`=이전 버전 id. 이 필드가 있으면:

- 요청은 `aura:createAgent` · 같은 `name`·`runtime` · `ephemeral` 아님 · `config.icon`은 허용 목록 값. `inputs`·`secret_refs`·`egress_hosts`는 받지 않는다.
- 이전 버전은 호출자 소유의 게시된 active `aura:createAgent`여야 한다. `inputs`·`secret_refs`·`egress_hosts`·에이전트 자체 오버레이가 있거나 `global`이면 `409 inherit_unsupported`, 이미 다른 active 버전이 대체했으면 `409 inherit_superseded`.
- 서버가 저장된 config에 `icon`과 `replaces`만 바꿔 INSERT한다. 요청 config의 다른 키는 무시한다.
- 같은 TX에서 이전 버전의 ACL 행(`group_id` 포함)과 모든 사용자의 즐겨찾기를 새 id로 복사한다. 둘 다 버전 id에 묶여 있고 Chat은 `group_id`를 읽을 수 없기 때문이다.
- 초안을 거치지 않는다. `source.publish` 기록이 생기면 이전 대화를 새 버전에서 이어갈 때 빌더 테스트 대화로 분류돼 History에서 빠진다([`chat-history-memory.md`](chat-history-memory.md)).

일반 등록에서 사용자가 보낸 `config.replaces`는 버린다. `config.icon`은 Admin 커스텀 번들도 쓸 수 있는 키라 일반 등록에서는 검사하지 않는다.

| 상황 | Chat 동작 |
|------|-----------|
| 이전 버전 retire 성공 | 카드는 새 버전 한 장. 이전 대화는 새 버전으로 이어진다 |
| `409 source_in_use` 등으로 retire 실패 | 변경은 성공. 이전 버전은 active로 남고 갤러리에서 숨긴다. 다음 아이콘 변경 때 다시 retire한다 |
| 숨은 이전 버전이 있을 때 공개범위 변경 | 숨은 버전에도 같은 공개범위를 적용한다 |
| 숨은 이전 버전이 있을 때 삭제 | 숨은 버전부터 retire한다. 막히면 현재 카드를 두고 오류를 보여 준다 |

`replaces`로 이어지지 않은 같은 이름의 버전들은 지금처럼 각각 카드로 보인다.

---

## 시작 문구 저장

`config.chat_starter = { intro?: string, questions?: string[] }`는 표시 전용 선택 키다. 화면 동작은 [`chat-ui.md`](chat-ui.md) «새 대화 시작 화면».

- `intro` 300자 · `questions` 4개 · 각 100자(UTF-16 단위). 앞뒤 공백을 지우고 빈 항목과 객체 안의 다른 키는 버린다. 모두 비면 키를 저장하지 않는다.
- 형식이 틀리거나 상한을 넘거나 줄바꿈·탭 외 제어 문자와 짝 없는 surrogate가 있으면 `400 chat_starter_invalid`.
- `aura:createAgent`의 일반 등록과 `inherit_change`에서만 검사한다. 다른 번들의 같은 키는 건드리지 않고 Chat도 읽지 않는다.
- 목록 요약에는 싣지 않는다. 상세 조회 권한은 기존 `GET /v1/sources/:id`와 같다.

---

## 게시 후 수정 · 이력 · 복원

owner는 게시된 에이전트의 이름·목표·지시사항·아이콘·시작 문구를 같은 slug의 새 버전으로 바꾼다. 대상 조건과 ACL·즐겨찾기 승계는 «게시 후 아이콘 변경»과 같다. 구현: [`agent-versions.js`](../../services/control/agent-versions.js).

### 쓰기 — `POST /v1/sources` + `inherit_from` + `inherit_change`

`inherit_from`=기준(현재 배포) 버전 id. `inherit_change`가 없으면 위의 아이콘 변경 흐름이다.

| `inherit_change.action` | 읽는 필드 | 결과 |
|---|---|---|
| `save` | `display_name` · `goal` · `instructions` · `icon?` · `chat_starter?` | 수정본 저장. 배포된 동작은 그대로 |
| `discard` | — | 수정본 버리기 |
| `deploy` | `save`와 같음 | 새 버전으로 교체 |
| `restore` | `restore_from` | 그 버전의 내용으로 새 버전 교체 |

- 세 텍스트는 앞뒤 공백을 지운 뒤 비어 있으면 `400 <필드>_required`(생성 화면과 같은 검증). `icon`이나 `chat_starter`가 없으면 현재 값을 둔다. `chat_starter`가 있으면 통째로 바꾸고 `null`·빈 값이면 지운다. 그 밖의 키와 요청 `config`·`id`·`version`·`reason`은 무시하고 id·version은 서버가 정한다.
- 서버는 저장된 config의 `display_name`·`goal`·`system_prompt`·`icon`·`chat_starter`만 바꾼다. 목표와 지시사항이 현재와 같으면 `goal`·`system_prompt`를 그대로 두고, 다르면 `goal + "\n\n" + 지시사항`으로 만든다.
- 복원은 대상 버전의 다섯 키를 원문 그대로 옮기고(없던 키는 지움) `config.restored_from`을 남긴다. 대상은 현재 버전의 `replaces`에 있는 같은 계보의 배포됐던 버전이어야 한다(`409 restore_invalid`). 공개범위와 나머지 설정은 현재 버전을 따른다.
- `replaces`·`restored_from`·`edit_of`·`edit_seq`·`edit_discarded`는 서버만 기록한다. 일반 `aura:createAgent` 등록에서는 버린다.

### 교체와 동시성

- 계보(`tenant, kind, name`)별 `pg_advisory_xact_lock`으로 직렬화한다. 기준 버전을 이미 대체한 버전이 있으면 `409 inherit_superseded`. 기존 아이콘 흐름도 activate 때 같은 잠금 안에서 다시 확인한다.
- `deploy`·`restore`는 한 TX에서 INSERT(`pending`, `ephemeral=false`) → `active` → ACL·즐겨찾기 복사 → 이전 버전 `retired`. 실패하면 전부 롤백된다. `source.publish`는 없다. audit `reason`에는 동작 이름만 남긴다.
- 다른 에이전트가 고정한 이전 버전은 active로 남고 응답 `kept`에 실린다. platform 테넌트 행은 다른 테넌트의 의존을 확인해야 하므로 커밋 뒤 기존 retire 절차로 정리한다.

### 수정본

- 같은 slug의 `pending` 행(`config.edit_of`=기준 id · `edit_seq` · `visibility=private`)에 수정 항목만 저장한다. 비운 `chat_starter`는 `{}`로 남기고, 이 키가 없는 예전 수정본은 기준 버전의 값을 따른다. ACL·즐겨찾기를 복사하지 않고, activate(`409 edit_draft`)와 공개범위 변경을 거부한다. 실행 경로와 이름 기준 조회는 active만 보므로 영향이 없다.
- `GET /v1/sources`에서 항상 빠진다. 사용자가 그 행을 직접 조회하면 ACL 적용 여부와 관계없이 404다. owner는 아래 `versions.draft`로만 읽는다.
- 기준 버전마다 `edit_seq`가 가장 큰 행 하나가 유효하다. `discard`는 내용 없는 `edit_discarded` 행을 더한다. 기준 버전이 교체되면 이전 수정본은 무효다.
- 저장 후 7일이 지나면 돌려주지 않는다. 행은 다른 `source_meta` 행처럼 남는다.

### 읽기 — `GET /v1/sources/:id?include=versions`

응답에 `versions`가 붙는다.

| 호출자 | `versions` |
|---|---|
| owner 아님 | `{ editable: false, reason }` — `not_owner` · `no_owner` |
| owner, 수정 불가 | `{ editable: false, reason }` — `not_published` · `superseded` · `unsupported_kind` · `admin_settings` · `global` |
| owner | `{ editable: true, shared, draft_ttl_days, draft, history }` |

`history`는 최신순이며 항목은 `{ id, version, revision, deployed_at, current, changed, restored_from, display_name, goal, instructions, icon, chat_starter }`이다. 현재 버전과 `replaces`로 이어진 배포됐던 행(active·retired, non-ephemeral, 같은 소유자)만 넣는다. `revision`은 계보에서 오래된 순 1부터, `deployed_at`은 `source.publish` → `source.activate` audit 시각 → `created_at`, `changed`는 직전 항목과 달라진 필드 이름이다. `draft`=`{ id, saved_at, expires_at, display_name, goal, instructions, icon, chat_starter }` 또는 `null`. 응답의 `chat_starter`는 항상 `{ intro, questions }`다.

---

## Commands

```bash
bash deploy/scripts/check-chat-self-service.sh
node services/control/self-service.selftest.js
node services/control/source-access.selftest.js
bash deploy/scripts/smoke-source-access.sh   # 임시 로컬 PostgreSQL
bash deploy/scripts/smoke-chat-self-service.sh
```
