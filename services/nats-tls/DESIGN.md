# NATS 클라이언트 TLS (Node · Python)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.2 · 환경변수와 동작: [`deploy/docs/nats-mtls-secrets.md`](../../deploy/docs/nats-mtls-secrets.md).

`nats.connect`에 넘길 TLS 옵션만 만든다. Rust는 `crates/aura-nats`의 `connect_from_env`.

| 파일 | 사용처 |
|------|--------|
| `nats-tls.js` | agent/mcp Node 함수(아카이브 루트로 복사) · control-admin 이미지 |
| `nats_tls.py` | agent/mcp Python 함수(아카이브 루트로 복사) |

## Commands

```bash
node services/nats-tls/nats-tls.selftest.js
python -m pytest services/nats-tls
bash deploy/scripts/smoke-nats-mtls.sh   # 로컬 nats-server로 mTLS·평문·혼용 확인
```
