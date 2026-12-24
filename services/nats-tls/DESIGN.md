# NATS 클라이언트 연결 (Node · Python)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.2 · 환경변수와 동작: [`deploy/docs/nats-mtls-secrets.md`](../../deploy/docs/nats-mtls-secrets.md).

`nats.connect`에 넘길 TLS 옵션과, NATS가 끊겼을 때의 동작을 정한다. Rust는 `crates/aura-nats`의 `connect_from_env`(async-nats는 기본값으로 계속 재연결한다).

| 파일 | 사용처 |
|------|--------|
| `nats-tls.js` | agent/mcp Node 함수(아카이브 루트로 복사) · control-admin 이미지 |
| `nats_tls.py` | agent/mcp Python 함수(아카이브 루트로 복사) |

## NATS가 끊겼을 때

| 상황 | 동작 |
|------|------|
| 오래 끊김 | 재연결을 포기하지 않는다. 라이브러리 기본값은 Node 10번(약 20초) · Python 60번(약 2분) 뒤 연결을 완전히 닫는다 |
| 끊긴 동안 들어온 요청·발행 | 최대 5초 기다렸다가 `nats_unavailable`. 같은 끊김에서 이미 5초를 기다렸으면 바로 실패한다(Node는 끊긴 때부터, Python은 끊긴 뒤 첫 요청부터 센다) |
| 처음 연결 | 5초 안에 안 되면 실패하고, 다음 호출이 다시 시도한다 |
| 연결이 완전히 닫힘 | 다음 호출이 새로 연결한다(`keepOpen` · `get_nats_deps` · `get_resolve`) |
| agent task가 왔는데 연결할 수 없음 | `nats_unavailable`로 실패. 설정을 읽지 못한 채 답하지 않는다 |

**끊긴 연결에 요청을 넘기지 않는 이유:** nats-py는 끊긴 동안 받은 것을 모아 두었다가 다시 붙으면 보낸다. 호출한 쪽이 이미 포기한 도구 호출이 그때 실행되고, 다시 시도한 것과 합쳐 두 번 실행될 수 있다. nats.js는 대부분 버린다. 그래서 보내기 전에 `ready()`로 연결을 확인한다. 새 요청 경로를 추가하면 여기에도 넣는다.

**보장하지 않는 것:** 보낸 뒤 답을 받기 전에 끊기면 실행됐는지 알 수 없고, 그 요청은 자기 제한 시간에 끝난다. 서버가 꺼진 것이 아니라 네트워크가 멈춘 경우에는 클라이언트가 끊긴 것을 늦게 알 수 있다.

## Commands

```bash
node services/nats-tls/nats-tls.selftest.js
NATS_SERVER_BIN=<nats-server> node services/nats-tls/reconnect.selftest.js   # 실제 nats-server를 껐다 켬
NATS_SERVER_BIN=<nats-server> python -m pytest services/nats-tls
bash deploy/scripts/smoke-nats-mtls.sh   # 로컬 nats-server로 mTLS·평문·혼용 확인
```
