# `aura-auth` — AuthN 엣지 (local 기본)

계약: [`../../deploy/docs/chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md) · Principal: `aura-principal`.  
DDL: [`../../deploy/sql/control_local_auth.sql`](../../deploy/sql/control_local_auth.sql).

**이 문서 범위:** 로컬 user/password 로그인 · bcrypt · 내부 HMAC JWT mint · Admin 자격 upsert · HTTP.  
**Non-goals:** OIDC 클라이언트 본구현(후속 `oidc` 모드) · ACL · Gateway 내장 AuthN · 비밀번호 평문/가역 암호.

---

## 레이아웃

| 경로 | 역할 |
|------|------|
| `src/lib.rs` | password · login · store · HTTP 핸들러 |
| `src/main.rs` | axum 바이너리 `aura-auth` |
| `Dockerfile` | distroless |

Store: `memory`(테스트·랩 비상) · `postgres`(Pooler · `local_auth_credentials`).

---

## Commands

```bash
cargo test -p aura-auth
cargo build -p aura-auth --release
bash deploy/scripts/check-chat-authn-edge.sh
bash deploy/scripts/smoke-local-auth.sh
```
