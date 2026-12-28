# crates/ — 플랫폼 Rust 공유 라이브러리 (Phase 0)

계약: [ARCHITECTURE.md](../ARCHITECTURE.md) §1 · §8 · §9.2 · §2.1.  
전환 계획: [ROADMAP.md](../ROADMAP.md) 「플랫폼 서비스 Rust 전환」 · 캔버스 `service-rust-migration` · [`deploy/docs/service-rust-phase0.md`](../deploy/docs/service-rust-phase0.md).

**이 문서 범위:** Cargo workspace 공유 crate 내부 API · Phase 0 스모크 바이너리 · Commands.  
**Non-goals:** 브리지/Gateway cutover(Phase 1+) · live NATS/PG CI 필수 · Admin UI·테넌트 번들.

---

## Workspace

| crate | 역할 |
|-------|------|
| `aura-envelope` | §8 JSON envelope 파싱·직렬화 · 256KB 가드 · Node 패리티 |
| `aura-nats` | async-nats 연결 · `connect_from_env`(인증서 env가 있으면 **mTLS** · 일부만 있으면 오류) · Core RR / JetStream pull 헬퍼 |
| `aura-tenant-tx` | `set_config('app.tenant_id', $1, true)` 전용 · `false`/세션 SET 금지 |
| `aura-otel` | attribute allowlist · `maskSecrets` 패리티 · 상관 ID 필수 |
| `aura-log` | 서비스 로그 설정 `init()` — stdout · 기본 수준 `info`(라이브러리는 `warn`) · `RUST_LOG`로 교체 |
| `aura-nats-smoke` | Phase 0 성공 바이너리: Core RR echo + JetStream pull echo · **distroless** 이미지 템플릿 |
| `aura-js-worker` | `memory_capture` JetStream pull 워커 — 한 건씩 처리 · 처리 중 연장 · 간격 재시도 · `AURA_DLQ` |
| `aura-s3` | 배치용 최소 S3 클라이언트(SigV4 · path-style · blocking) — ListObjectsV2 · DeleteObject |
| `aura-transit` | OpenBao Transit 암복호·키 파기 · kid `:`→`.` · mock/HTTP ([`services/transit/DESIGN.md`](../services/transit/DESIGN.md)) |
| `aura-principal` | 공유 `verify_principal` / HMAC mint · AuthN 엣지 계약([`chat-authn-edge.md`](../deploy/docs/chat-authn-edge.md)) · IdP SDK 없음 |
| `services/auth` (`aura-auth`) | AuthN 엣지 local bcrypt → mint · PG `local_auth_credentials` · ([`services/auth/DESIGN.md`](../services/auth/DESIGN.md)) |
| `services/<name>/` | 플랫폼 서비스 **Rust 루트** (`Cargo.toml`·`src/`) · agent/mcp는 `nodejs/`/`python/` · LLM egress client는 `clients/` |

스택 핀: `tokio` · `async-nats` · `serde`/`serde_json` · `reqwest` · `axum` · `sqlx`(control-resolve Pooler live; memory=후속). Object Store RustFS 트랙과 **별개**.

---

## 계약 불변 (wire)

- subject / envelope(`type`/`id`/`tenant_id`) / HTTP·Function 이름 / 기존 `check-*.sh` 기대 **변경 금지**.
- Strangler: shadow → canary → cutover → Node deprecate (Phase 1+).

---

## Commands

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo build -p aura-nats-smoke --release
bash deploy/scripts/check-service-rust-phase0.sh
# optional live NATS (lab):
# AURA_NATS_URL=nats://127.0.0.1:4222 cargo run -p aura-nats-smoke
```
