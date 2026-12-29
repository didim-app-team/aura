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

## Commands

```bash
bash deploy/scripts/check-chat-self-service.sh
node services/control/self-service.selftest.js
node services/control/source-access.selftest.js
bash deploy/scripts/smoke-source-access.sh   # 임시 로컬 PostgreSQL
bash deploy/scripts/smoke-chat-self-service.sh
```
