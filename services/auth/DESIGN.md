# `aura-auth` — AuthN 엣지 (local 기본 · oidc exchange)

계약: [`../../deploy/docs/chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md) · Principal: `aura-principal`.  
DDL: [`../../deploy/sql/control_local_auth.sql`](../../deploy/sql/control_local_auth.sql).  
oauth2-proxy: [`../../deploy/k8s/oauth2-proxy/`](../../deploy/k8s/oauth2-proxy/).

**이 문서 범위:** 로컬 user/password · bcrypt · 내부 HMAC JWT mint · **oidc claims exchange**(게이트) · Admin 자격 upsert · **본인 `POST /auth/password`** · HTTP.  
**Non-goals:** OIDC/openid **클라이언트 SDK** · ACL · Gateway 내장 AuthN · 비밀번호 평문/가역 암호 · IdP groups→control sync 배치 · 셀프 가입 · 이메일 reset.

---

## 레이아웃

| 경로 | 역할 |
|------|------|
| `src/lib.rs` | password · login · change_password · tenant name→UUID resolve · oidc_exchange · store |
| `src/main.rs` | axum 바이너리 `aura-auth` |
| `Dockerfile` | distroless |

Store: `memory`(테스트·랩 비상) · `postgres`(Pooler · `local_auth_credentials`).  
Env: `AURA_AUTH_MODE` · `AURA_OIDC_EXCHANGE_SECRET` · (`AURA_OIDC_EXCHANGE_ALWAYS` lab).

---

## Commands

```bash
cargo test -p aura-auth
cargo build -p aura-auth --release
bash deploy/scripts/check-chat-authn-edge.sh
bash deploy/scripts/smoke-local-auth.sh
bash deploy/scripts/smoke-oidc-auth.sh
```
