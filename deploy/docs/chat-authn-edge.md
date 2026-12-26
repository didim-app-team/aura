# Chat AuthN (엣지 분리)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 AuthN/AuthZ · Chat: [`chat-ui.md`](chat-ui.md) · ACL: [`chat-identity-acl.md`](chat-identity-acl.md).  
공유 검증: `crates/aura-principal`.  
로컬 자격: [`../sql/control_local_auth.sql`](../sql/control_local_auth.sql) · 서비스 [`../../services/auth/`](../../services/auth/).

**이 문서 범위:** 로그인·토큰 발급을 Gateway/control **바깥(엣지)** 에 두고, 서비스는 `Principal`만 소비하는 계약.  
**UI 경계:** Chat=`mode=local`일 때 로그인·본인 비밀번호 변경 · Admin=`PUT /auth/users`로 계정 생성·비밀번호 초기화 · `mode=oidc`면 Chat local 폼 숨김.  
**Non-goals:** Gateway/control에 IdP SDK·OIDC discovery·PKCE 내장 · AuthZ(ACL) · NATS Account · Dex/Keycloak를 제품 기본 IdP로 동봉 · **셀프 가입** · **이메일 forgot/reset**.

---

## 모드

| 모드 | 용도 | 엣지 |
|------|------|------|
| **`local`** (repo 기본) | 랩·부트스트랩 · 고객 IdP 없음 | `aura-auth` · user/password → bcrypt 검증 → 내부 HMAC JWT |
| **`oidc`** | 실고객 SSO | **oauth2-proxy**(고객 IdP) → nginx `/oauth2/` · claims → `aura-auth` **exchange** → 동일 내부 HMAC JWT |
| **`bypass`** | 랩만 | `AURA_AUTHN_BYPASS=1` + `X-Aura-Tenant-Id` / `X-Aura-Principal-Id` · 기본 off(제품 매니페스트에 없음) |

`local` SoR = PG `local_auth_credentials` (일방향 **bcrypt** 해시만 · 평문·앱 계층 암복호화 없음 · etcd/K8s Secret 경로 비사용).  
`user_meta`는 agent overlay이며 로그인 자격과 **분리**.  
**OIDC SDK는 Gateway/`control-admin`/`aura-auth`에 넣지 않는다** — IdP 클라이언트=oauth2-proxy만.

---

## 계약

1. **AuthN ≠ AuthZ.** AuthN=누구인지(엣지). AuthZ=agent/MCP 권한(`svc-control`만 · [`chat-identity-acl.md`](chat-identity-acl.md)).
2. **로그인 플로우는 엣지만.** `aura-auth`(replicas≥2) · (oidc 시) BFF/`oauth2-proxy`. Gateway·`aura-control-admin`에 `openid`/`oauth2` **클라이언트** 코드 금지. **로컬 비밀번호 검증은 `aura-auth`만.**
3. **서비스 입력 = 검증된 Principal.** 공유 `verify_principal(token) -> Principal { tenant_id, principal_id }` (`crates/aura-principal`). 서명·만료·issuer(또는 lab HMAC)만 검증.
4. **IdP/모드 교체 터치 범위 = AuthN 어댑터만.** `local`↔`oidc`↔SAML 등으로 바꿔도 GW/control/ACL 경로 불변.
5. **IdP groups claim = sync 입력.** 멤버십 SoR는 control 디렉터리([`chat-identity-acl.md`](chat-identity-acl.md)).
6. **Lab bypass.** Gateway `AURA_AUTHN_BYPASS=1` + 헤더만. **기본 off** — 켜지 않으면 Gateway는 `X-Aura-*` 헤더를 읽지 않는다. `AURA_HMAC_SECRET`도 bypass도 없으면 Gateway는 기동하지 않는다.

---

## 흐름

```text
# local
Browser → POST /auth/login {tenant_id,username,password}
       → aura-auth: tenant_id = UUID | tenant_meta.display_name → UUID
       → bcrypt verify → mint_hmac_token
       → Authorization: Bearer <internal JWT>
       → /chat/ · /v1/ · /agent/
Gateway / control-admin → verify_principal → Principal
       (control-admin: ops `AURA_ADMIN_BEARER` **또는** HMAC user JWT;
        user JWT는 Chat 경로만 · claims→`X-Aura-*` 바인딩)

# local self password change
Browser → POST /auth/password {current_password,new_password}
       → Authorization: Bearer <user JWT>
       → aura-auth: verify_principal → bcrypt current → hash new → upsert

# local admin create / password init
Admin UI → PUT /auth/users {tenant_id,username,principal_id,password}
         → Authorization: Bearer $AURA_ADMIN_BEARER

# oidc (고객)
Browser → /oauth2/ (oauth2-proxy · 고객 IdP)
       → POST /auth/oidc/exchange  (X-Aura-Oidc-Gate + tenant/principal claims)
       → aura-auth: mint_hmac_token (IdP JWT 검증 없음 · 게이트 신뢰)
       → Authorization: Bearer <internal JWT>
       → /chat/ · /v1/ · /agent/
```

nginx bake (`admin-ui`): `/auth/` → `aura-auth` · `/oauth2/` → `aura-oauth2-proxy` · `/chat/`·`/v1/`·`/agent/`는 기존 프록시(+Authorization 전달).

### Gateway

`Authorization: Bearer <JWT>`만 받는다(`services/gateway/src/authn.rs`). `AURA_HMAC_SECRET`은 `aura-auth`·`control-admin`·Gateway가 **같은 값**이어야 한다(셋 다 Secret `aura/aura-hmac`을 읽음 · `check-chat-authn-edge.sh`가 확인). 토큰이 없거나 틀리거나 만료면 **401** → Chat은 재로그인 창을 띄운다. ops bearer는 사람이 아니므로 받지 않는다.

**키 배포:** `deploy/scripts/ensure-hmac-secret.sh` — Secret이 없을 때만 무작위 키를 만들고, 값이 직접 적힌 Deployment를 셋 함께 Secret 참조로 바꾼다. `apply-*.sh`가 세 서비스를 적용하기 전에 실행한다. 저장소에 공개된 옛 기본값(`aura-dev-hmac-change-me`)은 누구나 토큰을 만들 수 있어 배포하지 않는다. `aura-auth`와 Gateway는 키가 없으면 기동하지 않는다.

**키 교체:** Secret을 지우고 `ensure-hmac-secret.sh`를 실행한 뒤 `kubectl -n aura rollout restart deploy/aura-auth deploy/aura-control-admin deploy/aura-gateway`. 발급된 토큰이 모두 무효가 되어 전원이 다시 로그인한다.

배포: **admin-ui(Chat) 다음 Gateway** 순서. 이전 Chat을 열어 둔 탭은 토큰을 보내지 않아 401이 나며 새로고침하면 된다. 로컬 `vite` 개발은 Gateway를 `AURA_AUTHN_BYPASS=1`로 띄운다. 스모크용 토큰: `deploy/scripts/mint-user-token.sh`.

### control-admin dual auth

| Bearer | 역할 | `/v1` 범위 |
|--------|------|-----------|
| `$AURA_ADMIN_BEARER` | ops | 전체 (Admin UI · scripts) |
| HMAC JWT (`AURA_HMAC_SECRET` = aura-auth와 동일) | user | Chat 허용 경로만 (`/v1/sources*` · `/v1/me*` · favorites/feedback/attachments/bundles · chat/sessions) · ACL/tenants/quotas/secrets/principals **거부(403)** |

검증 성공 시 JWT `tenant_id`/`principal_id`를 `X-Aura-Tenant-Id` / `X-Aura-Principal-Id`에 **덮어쓴다**(클라이언트 헤더 위조 불가). Node 구현: `services/control/principal-hmac.js`.

---

## Wire

### Principal

| 필드 | 출처 |
|------|------|
| `tenant_id` | JWT claim `tenant_id` 또는 lab 헤더 |
| `principal_id` | JWT `principal_id`(≡`sub` 역할) 또는 lab 헤더 |

### `aura-auth` HTTP

| Method | Path | 설명 |
|--------|------|------|
| `GET` | `/healthz` | liveness |
| `GET` | `/auth/mode` | `{ mode, oidc_exchange: bool, oauth2_path }` · `AURA_AUTH_MODE` |
| `POST` | `/auth/login` | body `{ tenant_id, username, password }` · **`tenant_id` = UUID 또는 `tenant_meta.display_name`**(대소문자 무시 · 단건만) → resolve 후 `{ token, tenant_id`**(항상 UUID)**`, principal_id, exp }` |
| `POST` | `/auth/password` | 본인 변경 · `Authorization: Bearer <user JWT>` · body `{ current_password, new_password }` · 응답 `{ ok: true }` · password 없음 |
| `PUT` | `/auth/users` | Admin 생성·비밀번호 초기화 · `Authorization: Bearer $AURA_ADMIN_BEARER` · body `{ tenant_id, username, principal_id, password }` · 응답에 password 없음 · `principal_id=aura-eval`은 예약이라 거절 |
| `POST` | `/auth/oidc/exchange` | oidc 브리지 · 헤더 `X-Aura-Oidc-Gate: $AURA_OIDC_EXCHANGE_SECRET` · body `{ tenant_id, principal_id, email?, groups? }` → 동일 `{ token, … }` |

잘못된 비밀번호·없는 유저·**없는/모호한 tenant name**·비UUID이면서 name 미매칭 → `401` (`invalid_credentials`). disabled → `403`.  
빈 `new_password`·현재와 동일 → `400` (`bad_request:…`).  
JWT·RLS SoR의 `tenant_id`는 **항상 UUID**. Chat Login UI는 Tenant **name** 우선(UUID advanced).
exchange 게이트 불일치 → `401`. `AURA_AUTH_MODE≠oidc` 이고 exchange 비활성 → `404` (`oidc_disabled`).

### oauth2-proxy

매니페스트: [`../k8s/oauth2-proxy/`](../k8s/oauth2-proxy/) · ns `aura` · Service `aura-oauth2-proxy`.  
고객 IdP env(`OIDC_ISSUER_URL` · `CLIENT_ID` · `CLIENT_SECRET` · `COOKIE_SECRET`) 없으면 랩에서 replicas=0 가능.  
nginx `auth_request`로 `/oauth2/auth` 호출 후 claims를 exchange에 넘기는 패턴 권장(쿠키/JWT 전달).

IdP `groups` claim → control 멤버십 sync는 [`chat-identity-acl.md`](chat-identity-acl.md) SoR 입력(후속 Admin/배치).

---

## Commands

```bash
bash deploy/scripts/check-chat-authn-edge.sh
cargo test -p aura-principal
cargo test -p aura-auth
bash deploy/scripts/smoke-local-auth.sh
bash deploy/scripts/smoke-oidc-auth.sh
bash deploy/scripts/smoke-chat-login-e2e.sh   # unit; AURA_CHAT_LOGIN_E2E_LIVE=1 → login→/v1/sources
node services/control/principal-hmac.selftest.js
```
