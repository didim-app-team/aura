# Chat Identity · ACL (AuthZ)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · §6.1 · AuthN: [`chat-authn-edge.md`](chat-authn-edge.md).  
DDL: [`../sql/control_acl.sql`](../sql/control_acl.sql).  
평가: [`../../services/control/src/acl.rs`](../../services/control/src/acl.rs) · resolve 게이트 [`acl_gate.rs`](../../services/control/src/acl_gate.rs) · list [`acl-enforce.js`](../../services/control/acl-enforce.js).  
Admin: [`admin-ui.md`](admin-ui.md) · Chat: [`chat-ui.md`](chat-ui.md).

**이 문서 범위:** 테넌트 **유저·그룹·멤버십** · **에이전트 가시성** · **MCP 소스별 grant** · **platform 카탈로그(`global`)** · list/resolve/invoke/MCP tool 게이트.  
**Non-goals:** OIDC 플로우 · 시크릿 Key UI(Admin secrets) · 스케줄 · ops 대시보드 · **테넌트↔테넌트 복제/Promote/Fork** · Chat에서 `global` 설정.  
Admin ACL CRUD UI: [`admin-acl-crud.md`](admin-acl-crud.md).

---

## 경계

| 역할 | UI | API |
|------|-----|-----|
| 테넌트 관리자 | Admin | 유저/그룹 CRUD · agent/MCP ACL · audit ([`admin-acl-crud.md`](admin-acl-crud.md)) |
| 플랫폼 ops | Admin · tenant=`platform` | platform source에 `global` ACL · 직접 등록(activate) |
| 셀프서비스 | Chat | 프로필·내 그룹 · 내 에이전트 공개범위(`private|group|tenant`) · 갤러리 필터 |

쓰기 소유: **`svc-control`만**. 런타임 Function은 resolve **read** + 교집합 적용만.

---

## 가시성 · grant

**Agent visibility** (`control_source_acl` 우선 · 없으면 `source_meta.config.visibility`):

| 값 | 의미 | 누가 설정 |
|----|------|-----------|
| `private` | owner `principal_id`만 | Chat owner · Admin |
| `group` | 지정 그룹 멤버만 | Chat owner · Admin |
| `tenant` | 호출자 테넌트 내 모두 | Chat owner · Admin |
| `global` | 테넌트 무관(플랫폼 카탈로그) | **Admin · platform source만** |
| `public` | **`tenant` alias**(wire 수용 · 저장 normalize=`tenant`) | 호환 |

**MCP grant** (`control_source_acl(resource_kind=mcp)`):

| 형태 | 의미 |
|------|------|
| `principal_id` | 해당 유저만 (`visibility=private`) |
| `group_id` | 그룹 멤버 (`visibility=group`) |
| `visibility=tenant` · principal/group null | 테넌트 전원 |
| `visibility=global` · principal/group null | 플랫폼 MCP · 전 테넌트 (platform source만) |

Agent `cfg.tools` allowlist와 **교집합**(resolve 시 필터 · 항목은 서버 이름 문자열 또는 `{server, …}` 객체 — 객체는 `server`로 판정하고 모양은 유지). grant 없으면 MCP resolve/`aura.rpc.mcp.tool` 거부(`acl_denied`).

갤러리 필터: 전체 / 테넌트전체 / 그룹 / 내가제작 / 플랫폼 / 초안(`ephemeral`·owner만) — Chat 클라이언트 + **서버 list 필터**(enforce 시).

---

## Platform 카탈로그

- Env **`AURA_PLATFORM_TENANT_ID`**(UUID). 랩 핀: `00000000-0000-4000-a000-000000000001`.
- `tenant_meta(id=…, display_name=platform)` 시드(ensure/init).
- `global` ACL은 **source.tenant_id == platform** 일 때만 쓰기 허용(그 외 400).
- **RLS 불변:** 정책에 platform 구멍을 뚫지 않음. list/resolve는 앱이 caller TX 후 **platform GUC 두 번째 TX**로 합성.
- Resolve: caller `(kind,name,version)` miss → platform 동일 키 → ACL `global`(agent) 또는 MCP `global`/`tenant` 평가. **양쪽에 동일 키면 caller 우선.**
- 비즈니스 `tenant_id`(memory/checkpoints)는 **호출자 유지**. 번들 GetObject는 `source.tenant_id`(platform prefix 가능).
- v1: platform source에 대한 **타 테넌트 `user_meta` overlay 없음**.

---

## 게이트 (live)

1. `GET /v1/sources` — caller 테넌트 ∪ platform(`global` 통과) · `AURA_ACL_ENFORCE=1`이고 `X-Aura-Principal-Id` 있으면 ACL 필터(ops·principal 없음 → caller 전체; platform은 global만).
2. `aura.rpc.control.resolve` — 미인가 → `control.resolve.error` / `error=acl_denied` · miss 시 platform fallback. 평가 principal `aura-eval`은 선택 테넌트의 에이전트(가시성 무관)와 grant가 있는 MCP를 호출할 수 있다. Gateway는 이 principal을 Job SA TokenReview가 통과한 요청에만 붙인다.
3. Gateway invoke — resolve 실패 시 거부(별도 GW ACL 클라이언트 없음).
4. `aura.rpc.mcp.tool` — resolve ACL + (agent 경로) `cfg.tools` 교집합.

**플래그:** `AURA_ACL_ENFORCE=1|true|yes|on` → enforce. 코드 기본값은 off, 제품 매니페스트(`deploy/k8s/control-{admin,resolve}`)는 **on**(랩 포함) · control-resolve·control-admin·(간접) mcp resolve. 등록은 grant를 자동으로 만들지 않으므로 on에서는 grant 없는 소스가 아무에게도 보이지 않는다 — 등록 후 Admin ACL로 범위를 지정한다.

---

## Commands

```bash
bash deploy/scripts/check-chat-identity-acl.sh
cargo test -p aura-control --lib acl
node services/control/acl-enforce.selftest.js
bash deploy/scripts/smoke-acl-enforce.sh
```
