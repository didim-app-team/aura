# NATS mTLS + 시크릿 마스킹 / TTL 캐시 무효화 (M3 · §9.2)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §9.2.  
내부: [`../../services/control/DESIGN.md`](../../services/control/DESIGN.md).  
매니페스트: [`deploy/k8s/nats-mtls/`](../k8s/nats-mtls/).

**이 문서 범위:** NATS 클라이언트 **mTLS**(`verify: true`) · 로그/트레이스 **시크릿 마스킹** · Function 프로세스 시크릿 캐시 **TTL ≤ 60s** + `aura.events.control.secrets.rotated` 무효화.  
**Non-goals:** (선택 F1) subject 샤딩 · live cert 발급을 CI PASS 필수 조건으로 두지 않음 · NATS Account 격리(출시 후) · OpenBao 시크릿 스토어 · base `deploy/k8s/base/nats.yaml` 로컬 plaintext 스모크 제거.  
**랩 `secrets_ref` SoR:** K8s Secret — [`secrets-k8s-ref.md`](secrets-k8s-ref.md).  
**M4 OTel:** Function·NATS·PG 스팬 allowlist + 상관 ID — [`otel-function-nats-pg.md`](otel-function-nats-pg.md) · `check-otel-function-nats-pg.sh`(live Collector는 그 문서 Non-goals).

---

## 집행 위치

1. **서버** — `deploy/k8s/nats-mtls/` overlay: `nats.conf` top-level `tls { … verify: true }` + Secret `aura-nats-mtls` (키만; PEM 값은 out-of-band).
2. **클라이언트** — 아래 「클라이언트 연결」. Rust=`crates/aura-nats` `connect_from_env` · Node/Python=[`services/nats-tls/`](../../services/nats-tls/).
3. **마스킹** — `mask_secrets` / `mask_secrets_for_log` (`crates/aura-otel`). `secrets`·`token`·`authorization`·`api_key`·`password`·`client_secret` 등 → `***`. `secrets_ref`는 참조 이름이므로 유지.
4. **캐시** — 번들 입력 시크릿 조회(`services/secrets-resolver` `select-inputs`) TTL 최대 **60초**. 로테이션 이벤트 `aura.events.control.secrets.rotated`에 의한 즉시 무효화는 **미구현**(ROADMAP).
5. **금지** — 시크릿 plaintext를 `AURA_EVENTS`·DLQ·`aura.stream.*` 프레임·OTel attribute에 기록.

로컬/M0 스모크는 `base/nats.yaml`(plaintext) 유지 가능. **출시·프로덕션**은 overlay `deploy/k8s/nats-mtls/` + 실 PEM.

> **구현 상태 (2026-12-23):** 클라이언트 지원까지다. 배포 매니페스트는 아직 인증서를 주지 않아 랩은 **평문**이다. 남은 일: 인증서 발급·Secret 배포, overlay 적용 — 지금은 `kubectl apply -k`가 `../base/nats.yaml` 참조 제한으로 실패하고, 자리표시자 Secret이 실제 PEM을 덮어쓸 수 있다.

---

## 클라이언트 연결

| 환경변수 | 값 |
|----------|-----|
| `NATS_TLS_CA_FILE` | 서버 인증서를 확인할 CA PEM 경로 |
| `NATS_TLS_CERT_FILE` · `NATS_TLS_KEY_FILE` | 클라이언트 인증서·키 PEM 경로 |

- **셋 다** 있으면 mTLS, **하나도 없으면** 평문. 일부만 있거나 파일을 읽지 못하면 연결하지 않는다.
- mTLS로 설정한 클라이언트는 서버가 TLS를 제공하지 않으면 평문으로 내려가지 않고 실패한다.
- `NATS_URL`의 호스트 이름이 서버 인증서 SAN에 있어야 한다(`nats.aura.svc.cluster.local`).
- 인증서를 교체하면 Rust·Python 프로세스는 재시작해야 한다. Node는 다시 연결할 때 파일을 새로 읽는다.
- Fission Function은 env 필드가 없으므로 런타임 Environment의 `container.env`로 준다.

**전환 순서:** ① 이 클라이언트 코드를 **전부** 배포 → ② 서버를 `tls` + `allow_non_tls: true`(평문·TLS 동시)로 → ③ 서비스별로 인증서 지정 → ④ `/connz`의 `tls_version`으로 모두 TLS인지 확인 → ⑤ `allow_non_tls` 제거.
①이 먼저인 이유: 이전 Node 클라이언트는 서버가 둘 다 받으면 설정이 없어도 스스로 TLS를 시도하다 실패한다(`nats.js`는 `tls: null`이어야 평문을 유지).

---

## 이벤트

| subject | 의미 | 캐시 동작 |
|---------|------|-----------|
| `aura.events.control.secrets.rotated` | 키 로테이션/revoke | `secrets_ref`/`key` → 단건; `tenant_id` → 테넌트 접두; 무스코프 → `invalidateAll` |

페이로드에 시크릿 **값**을 넣지 않는다 — ref/id만.

---

## 배포

| 항목 | 값 |
|------|-----|
| Overlay | `deploy/k8s/nats-mtls/` (base `nats` StatefulSet patch) |
| ConfigMap | `aura-nats-mtls-conf` · `verify: true` |
| Secret | `aura-nats-mtls` · `ca.pem` / `server-*.pem` / `client-*.pem` (값 Non-goal) |
| Monitor | `:8222` HTTP 유지 (KEDA `/jsz`; mTLS verify는 client port만) |

---

## 검증

```bash
bash deploy/scripts/check-nats-mtls-secrets.sh
node services/nats-tls/nats-tls.selftest.js
cargo test -p aura-nats -p aura-otel
bash deploy/scripts/smoke-nats-mtls.sh   # 로컬 nats-server(NATS_SERVER_BIN) · 클러스터 불필요
```

M3 성공 기준: **시크릿 평문 로그 없음** · resolve/채널은 mTLS 계약 · TTL≤60s + rotate 무효화 게이트 green.
