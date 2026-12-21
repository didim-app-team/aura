# Admin ACL CRUD (유저 · 그룹 · grant)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · AuthZ: [`chat-identity-acl.md`](chat-identity-acl.md) · Admin: [`admin-ui.md`](admin-ui.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql).  
구현: [`../../services/control/acl-admin.js`](../../services/control/acl-admin.js) · UI [`../../services/admin-ui/src/features/acl/`](../../services/admin-ui/src/features/acl/).

**이 문서 범위:** 테넌트 관리자용 **principals/groups/members CRUD** · **agent visibility ACL** · **MCP grant** · Admin UI ACL 탭 · audit · **`mode=local` 비밀번호 초기화**(Chat 비포함).  
**Non-goals:** Chat 셀프서비스(→[`chat-self-service.md`](chat-self-service.md)) · oidc IdP 유저 프로비저닝 · 역할(RBAC) 계층 · 벨 알림 · 이메일 forgot/reset · 도구 실행 정책(승인·차단 → [`hitl-approval.md`](hitl-approval.md) §3.6 · grant는 "쓸 수 있는가", 정책은 "승인 없이 실행되는가").

---

## 경계

| 동작 | 누가 | API |
|------|------|-----|
| 유저 upsert/rename | Admin Bearer | `GET/POST /v1/principals` · `PATCH /v1/principals/:id` |
| 그룹 create/delete | Admin Bearer | `GET/POST /v1/groups` · `DELETE /v1/groups/:id` |
| 멤버십 | Admin Bearer | `GET/PUT/DELETE /v1/groups/:id/members/:principalId` |
| agent ACL | Admin Bearer | `GET/PUT /v1/sources/:id/acl` (`visibility`·owner·group) |
| MCP grants | Admin Bearer | `GET/PUT /v1/sources/:id/acl` (`grants[]`) · `DELETE …/acl/:aclId` |
| local 비밀번호 초기화 | Admin Bearer | `PUT /auth/users` (`aura-auth`) · body `{ tenant_id, username, principal_id, password }` · 값 재조회 없음 · `mode≠local`이면 UI 숨김 |

쓰기 소유: **`svc-control`**(디렉터리/ACL) · **`aura-auth`**(local 자격). Chat owner visibility는 셀프서비스 경로와 공유 SoR(`control_source_acl`).  
username 기본=`principal_id`(동일 문자열 허용). Chat 본인 변경은 [`chat-authn-edge.md`](chat-authn-edge.md) `POST /auth/password`.

---

## Chat API (live)

| 동작 | Method · Path | body / 비고 |
|------|---------------|-------------|
| list principals | `GET /v1/principals` | `{ principals: [{ principal_id, display_name, email? }] }` |
| upsert principal | `POST /v1/principals` | `{ principal_id, display_name?, email? }` |
| patch principal | `PATCH /v1/principals/:principalId` | `{ display_name?, email? }` |
| list groups | `GET /v1/groups` | `{ groups: [{ id, name }] }` |
| create group | `POST /v1/groups` | `{ name }` |
| delete group | `DELETE /v1/groups/:groupId` | cascade members |
| list members | `GET /v1/groups/:groupId/members` | `{ members: [{ principal_id }] }` |
| add member | `PUT /v1/groups/:groupId/members/:principalId` | |
| remove member | `DELETE /v1/groups/:groupId/members/:principalId` | |
| get source ACL | `GET /v1/sources/:id/acl` | agent=`{visibility,…}` · mcp=`{grants:[…]}` |
| put source ACL | `PUT /v1/sources/:id/acl` | agent: `{visibility,owner_principal?,group_id?}` · mcp: `{grants:[{principal_id?\|group_id?\|visibility?}]}` replace |
| delete acl row | `DELETE /v1/sources/:id/acl/:aclId` | mcp grant row |

헤더: `Authorization: Bearer` · `X-Aura-Tenant-Id`. 모든 쓰기 → `control_audit`.

Agent visibility=`private|group|tenant|global` (`public`→`tenant` alias). **`global`은 source가 `AURA_PLATFORM_TENANT_ID`일 때만**(아니면 400).  
MCP grant: principal 또는 group **또는** `visibility=tenant|global`(principal/group null). `global`은 platform source만.

---

## Commands

```bash
bash deploy/scripts/check-admin-acl-crud.sh
node services/control/acl-admin.selftest.js
bash deploy/scripts/smoke-admin-acl-crud.sh
```
