# Chat Favorites (Gallery 즐겨찾기)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · §6.1 · Chat: [`chat-ui.md`](chat-ui.md) · ACL: [`chat-identity-acl.md`](chat-identity-acl.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql) (`control_favorites`).  
구현: [`../../services/control/favorites.js`](../../services/control/favorites.js) · admin HTTP [`admin-http.js`](../../services/control/admin-http.js).  
UI: [`../../services/chat-ui/src/lib/favorites.ts`](../../services/chat-ui/src/lib/favorites.ts) · Gallery 토글.

**이 문서 범위:** principal별 **에이전트 즐겨찾기** SoR = `control_favorites` · Gallery list/toggle HTTP.  
**Non-goals:** MCP 즐겨찾기 · 공유/팀 즐겨찾기 · 드래그 정렬 · Admin CRUD UI.

---

## 역할

| 관심사 | SoR | 비고 |
|--------|-----|------|
| star / unstar / list | `control_favorites` (`svc-control` 쓰기) | principal 소유만 |
| Gallery 필터 | Chat 클라이언트 + list 결과 | 서버는 id 집합만 |

쓰기 소유: **`svc-control`만**. Chat SPA는 `/v1/favorites*` (admin-ui nginx → control-admin).

---

## 스키마 (요약)

`control_favorites`: `tenant_id`, `principal_id`, `source_meta_id` → `source_meta(id)` CASCADE, `UNIQUE(principal_id, source_meta_id)`, FORCE RLS(`app.tenant_id`).

애플리케이션은 항상 `principal_id = X-Aura-Principal-Id`로 스코프한다(헤더만 · body 신뢰 금지).

---

## Chat API (live)

| 동작 | Method · Path | 효과 |
|------|---------------|------|
| list | `GET /v1/favorites` | 호출 principal의 `source_meta_id` 목록 |
| star | `PUT /v1/favorites/:source_meta_id` | idempotent INSERT · source 존재·동일 tenant·`kind=agent` |
| unstar | `DELETE /v1/favorites/:source_meta_id` | 해당 principal 행 DELETE |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

응답 예: `{ "favorites": [ { "source_meta_id": "…", "created_at": "…" } ] }` · PUT `{ "favorite": true, "source_meta_id": "…" }` · DELETE `{ "favorite": false, "source_meta_id": "…" }`.

---

## Commands

```bash
bash deploy/scripts/check-chat-favorites.sh
node services/control/favorites.selftest.js
node services/control/admin-http.selftest.js
bash deploy/scripts/smoke-chat-favorites.sh
```
