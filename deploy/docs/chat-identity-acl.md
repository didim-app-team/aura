# Chat Identity · ACL (AuthZ)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · §6.1 · AuthN: [`chat-authn-edge.md`](chat-authn-edge.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql).  
Admin: [`admin-ui.md`](admin-ui.md) · Chat: [`chat-ui.md`](chat-ui.md).

**이 문서 범위:** 테넌트 **유저·그룹·멤버십** · **에이전트 가시성** · **MCP 소스별 grant** · list/resolve/invoke 게이트.  
**Non-goals:** OIDC 플로우 · 시크릿 Key UI(Admin secrets) · 스케줄 · ops 대시보드.

---

## 경계

| 역할 | UI | API |
|------|-----|-----|
| 테넌트 관리자 | Admin | 유저/그룹 CRUD · agent/MCP ACL · audit |
| 셀프서비스 | Chat | 프로필·내 그룹 · 내 에이전트 공개범위 · 갤러리 필터 |

쓰기 소유: **`svc-control`만**. 런타임 Function은 resolve **read** + 교집합 적용만.

---

## 가시성 · grant

**Agent visibility** (`source_meta.config.visibility` 또는 ACL 테이블):

| 값 | 의미 |
|----|------|
| `public` | 테넌트 내 모두 |
| `group` | 지정 그룹 멤버만 |
| `private` | owner `principal_id`만 |

**MCP grant:** `source_meta(kind=mcp)` → group 또는 user. Agent `cfg.tools` allowlist와 **교집합** — grant 없으면 tool 호출 거부.

갤러리 필터: 전체 / 모두공개 / 그룹 / 내가제작 / 초안(`ephemeral`·owner만).

---

## 게이트

1. `GET /v1/sources` — ACL 통과 행만.
2. `aura.rpc.control.resolve` — 미인가 → 에러(호출자 404/403).
3. Gateway invoke — resolve/ACL 실패 시 거부.
4. `aura.rpc.mcp.tool` — cfg.tools ∩ MCP grants.

Lab: `AURA_ACL_ENFORCE=0`이면 기존처럼 전부 허용(문서화).

---

## Commands

```bash
bash deploy/scripts/check-chat-identity-acl.sh
cargo test -p aura-control --lib acl
```
