# Chat AuthN (엣지 분리)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 AuthN/AuthZ · Chat: [`chat-ui.md`](chat-ui.md) · ACL: [`chat-identity-acl.md`](chat-identity-acl.md).  
공유 검증: `crates/aura-principal`.

**이 문서 범위:** OIDC/SSO **로그인·토큰 교환·갱신·로그아웃**을 Gateway/control **바깥**에 두고, 서비스는 `Principal`만 소비하는 계약.  
**Non-goals:** Gateway/control에 IdP SDK·OIDC discovery·PKCE 내장 · AuthZ(ACL) · NATS Account.

---

## 계약

1. **AuthN ≠ AuthZ.** AuthN=누구인지(엣지). AuthZ=agent/MCP 권한(`svc-control`만 · [`chat-identity-acl.md`](chat-identity-acl.md)).
2. **IdP 플로우는 엣지만.** BFF · `oauth2-proxy` · 또는 얇은 `aura-auth`(replicas≥2). Gateway·`aura-control-admin` 소스에 `openid`/`oauth2` **클라이언트** 코드 금지.
3. **서비스 입력 = 검증된 Principal.** 공유 `verify_principal(token) -> Principal { tenant_id, principal_id }` (`crates/aura-principal`). 서명·만료·issuer(또는 lab HMAC)만 검증.
4. **IdP 교체 터치 범위 = AuthN 어댑터만.** SAML/패스키 등으로 바꿔도 GW/control/ACL 경로 불변.
5. **IdP groups claim = sync 입력.** 멤버십 SoR는 control 디렉터리([`chat-identity-acl.md`](chat-identity-acl.md)).
6. **Lab bypass.** `AURA_AUTHN_BYPASS=1` + 헤더 `X-Aura-Tenant-Id` / `X-Aura-Principal-Id` 만(문서·체크에 명시). Prod 기본 off.

---

## 흐름

```text
Browser → Edge AuthN (OIDC login/callback)
       → session cookie 또는 short-lived 내부 JWT
       → /chat/ · /v1/ · /agent/
Gateway / control-admin → verify_principal → Principal
                       → (AuthZ는 control ACL)
```

nginx bake (`admin-ui`): `/oauth2/` 또는 `/auth/` → 엣지 · `/chat/`·`/v1/`·`/agent/`는 기존과 동일 프록시(+쿠키/Authorization 전달).

---

## Principal wire

| 필드 | 출처 |
|------|------|
| `tenant_id` | JWT claim `tenant_id` 또는 lab 헤더 |
| `principal_id` | JWT `sub` 또는 lab 헤더 |

Gateway는 기존처럼 invoke 소유 principal만 SSE/WS·`aura.control` 인가.

---

## Commands

```bash
bash deploy/scripts/check-chat-authn-edge.sh
cargo test -p aura-principal
```
