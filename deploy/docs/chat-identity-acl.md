# Chat Identity · ACL (AuthZ)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · §6.1 · AuthN: [`chat-authn-edge.md`](chat-authn-edge.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql).  
평가: [`../../services/control/src/acl.rs`](../../services/control/src/acl.rs) · resolve 게이트 [`acl_gate.rs`](../../services/control/src/acl_gate.rs) · list [`acl-enforce.js`](../../services/control/acl-enforce.js).  
Admin: [`admin-ui.md`](admin-ui.md) · Chat: [`chat-ui.md`](chat-ui.md).

**이 문서 범위:** 테넌트 **유저·그룹·멤버십** · **에이전트 가시성** · **MCP 소스별 grant** · list/resolve/invoke/MCP tool 게이트.  
**Non-goals:** OIDC 플로우 · 시크릿 Key UI(Admin secrets) · 스케줄 · ops 대시보드.  
Admin ACL CRUD UI: [`admin-acl-crud.md`](admin-acl-crud.md).

---

## 경계

| 역할 | UI | API |
|------|-----|-----|
| 테넌트 관리자 | Admin | 유저/그룹 CRUD · agent/MCP ACL · audit ([`admin-acl-crud.md`](admin-acl-crud.md)) |
| 셀프서비스 | Chat | 프로필·내 그룹 · 내 에이전트 공개범위 · 갤러리 필터 |

쓰기 소유: **`svc-control`만**. 런타임 Function은 resolve **read** + 교집합 적용만.

---

## 가시성 · grant

**Agent visibility** (`control_source_acl` 우선 · 없으면 `source_meta.config.visibility`):

| 값 | 의미 |
|----|------|
| `public` | 테넌트 내 모두 |
| `group` | 지정 그룹 멤버만 |
| `private` | owner `principal_id`만 |

**MCP grant:** `control_source_acl(resource_kind=mcp)` → group 또는 user. Agent `cfg.tools` allowlist와 **교집합**(resolve 시 필터). grant 없으면 MCP resolve/`aura.rpc.mcp.tool` 거부(`acl_denied`).

갤러리 필터: 전체 / 모두공개 / 그룹 / 내가제작 / 초안(`ephemeral`·owner만) — Chat 클라이언트 + **서버 list 필터**(enforce 시).

---

## 게이트 (live)

1. `GET /v1/sources` — `AURA_ACL_ENFORCE=1`이고 `X-Aura-Principal-Id` 있으면 ACL 통과 행만(ops·principal 없음 → 전체).
2. `aura.rpc.control.resolve` — 미인가 → `control.resolve.error` / `error=acl_denied`.
3. Gateway invoke — resolve 실패 시 거부(별도 GW ACL 클라이언트 없음).
4. `aura.rpc.mcp.tool` — resolve ACL + (agent 경로) `cfg.tools` 교집합.

**플래그:** `AURA_ACL_ENFORCE=1|true|yes|on` → enforce. **기본 off**(랩). Prod 권장 on · control-resolve·control-admin·(간접) mcp resolve.

---

## Commands

```bash
bash deploy/scripts/check-chat-identity-acl.sh
cargo test -p aura-control --lib acl
node services/control/acl-enforce.selftest.js
bash deploy/scripts/smoke-acl-enforce.sh
```
