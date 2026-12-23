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

1. **서버** — `deploy/k8s/nats-mtls/` overlay: `nats.conf` top-level `tls { … verify: true }` + Secret `aura-nats-mtls` (`nats-certs.sh`가 생성 · 매니페스트에는 없음).
2. **클라이언트** — 아래 「클라이언트 연결」. Rust=`crates/aura-nats` `connect_from_env` · Node/Python=[`services/nats-tls/`](../../services/nats-tls/).
3. **마스킹** — `mask_secrets` / `mask_secrets_for_log` (`crates/aura-otel`). `secrets`·`token`·`authorization`·`api_key`·`password`·`client_secret` 등 → `***`. `secrets_ref`는 참조 이름이므로 유지.
4. **캐시** — 번들 입력 시크릿 조회(`services/secrets-resolver` `select-inputs`) TTL 최대 **60초**. 로테이션 이벤트 `aura.events.control.secrets.rotated`에 의한 즉시 무효화는 **미구현**(ROADMAP).
5. **금지** — 시크릿 plaintext를 `AURA_EVENTS`·DLQ·`aura.stream.*` 프레임·OTel attribute에 기록.

로컬/M0 스모크는 `base/nats.yaml`(plaintext) 유지 가능. **출시·프로덕션**은 overlay `deploy/k8s/nats-mtls/`.

> **구현 상태 (2026-12-23):** 클라이언트 지원·인증서 스크립트·배포 설정까지 있다. **랩에는 적용하지 않아 아직 평문**이다.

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
- Fission Function은 env 필드가 없으므로 런타임 Environment의 `podspec`으로 준다.

---

## 인증서

`deploy/scripts/nats-certs.sh`가 자체 CA로 발급한다(cert-manager 불필요). 키를 출력하거나 저장소에 쓰지 않는다.

| Secret | 내용 | 마운트 |
|--------|------|--------|
| `aura/aura-nats-ca` | CA 인증서·**CA 키** | 없음 (스크립트만 읽음) |
| `aura/aura-nats-mtls` | CA 인증서 · 서버 인증서·키 | NATS |
| `aura/nats-tls.<워크로드 이름>` | CA 인증서 · 클라이언트 인증서·키 · `NATS_TLS_*_FILE` 경로 | 그 워크로드만 |
| `default/nats-tls.aura-functions` | 위와 같음 | Fission 런타임 4개 공용 |
| `aura/nats-tls.aura-ops` | 위와 같음 | 스크립트의 nats-box 파드(`nats-box-lib.sh`) |

- 서버·클라이언트 인증서는 365일. 30일 넘게 남았으면 다시 실행해도 그대로 두고, `RENEW=1`이면 새로 발급한다. 발급 뒤 해당 워크로드(서버면 NATS)를 재시작한다. 자동 갱신은 없다 — `status`로 만료일을 확인한다.
- CA는 10년이며 스크립트가 교체하지 않는다.
- 테넌트 번들은 Function 프로세스 안에서 돌기 때문에 `aura-functions` 인증서를 읽을 수 있다. mTLS는 클러스터의 다른 파드와 외부를 막을 뿐, **테넌트 간 격리가 아니다**(subject 권한은 별도 작업).

## 서비스 연결

`deploy/k8s/nats-client-tls/{deployment,cronjob,environment}` — 각 서비스 `kustomization.yaml`의 `components:`에 한 줄로 붙인다. Secret 참조가 모두 `optional`이라 **Secret이 없으면 평문, 있으면 다음 재시작부터 mTLS**다. `apply-product.sh`·`apply-ghcr-pin.sh`를 다시 실행해도 유지된다.

**이미 떠 있는 서비스에 처음 붙일 때**는 `nats-certs.sh wire <이름>`을 쓴다. `apply-ghcr-pin.sh`는 대부분의 서비스에서 이미지만 바꾸므로 이 연결이 들어가지 않고, 매니페스트를 직접 적용하면 거기 적힌 이전 이미지로 돌아간다. `wire`는 인증서 부분만 추가한다(그 서비스는 한 번 재시작). `aura-functions`는 `kubectl apply -k deploy/k8s/runtime-envs`로 붙인다 — `aura-egress-proxy`가 먼저 떠 있어야 하고 Fission 풀 파드가 새로 뜬다.

```yaml
components:
  - ../nats-client-tls/deployment
```

## 전환 순서

1. mTLS를 지원하는 이미지와 Function 패키지를 **전부** 배포한다. 이전 Node 클라이언트는 서버가 둘 다 받으면 설정이 없어도 스스로 TLS를 시도하다 실패한다(`nats.js`는 `tls: null`이어야 평문을 유지).
2. 서비스마다 인증서 자리를 붙인다. Secret이 없으므로 평문 그대로다.

   ```bash
   bash deploy/scripts/nats-certs.sh wire aura-memory-capture
   ```

3. 서버를 평문·TLS 동시 허용으로 바꾼다. **NATS가 재시작되어 연결이 잠시 끊긴다.**

   ```bash
   bash deploy/scripts/nats-certs.sh server
   kubectl apply -k deploy/k8s/nats-mtls-mixed
   ```

4. 하나씩 인증서를 발급하고 재시작한다. 이름은 `nats-certs.sh names`. 서버가 TLS를 제공하기 전에는 스크립트가 발급을 거부한다(인증서가 있는 클라이언트는 평문 서버에 붙지 않으므로).

   ```bash
   bash deploy/scripts/nats-certs.sh client aura-memory-capture
   kubectl -n aura rollout restart deploy/aura-memory-capture
   ```

   CronJob은 다음 실행부터 적용된다. `aura-functions`는 `default`의 Fission 풀 파드를 새로 띄워야 한다.
5. 모두 TLS인지 확인한다. CronJob처럼 잠깐만 붙는 클라이언트는 그 순간의 목록에 없을 수 있으므로 위 이름의 만료일이 모두 있는지도 본다.

   ```bash
   bash deploy/scripts/nats-certs.sh status --require-tls
   ```

6. 평문을 막는다(NATS 재시작): `kubectl apply -k deploy/k8s/nats-mtls`. 이때부터 인증서가 없는 `deploy/dev/` 스모크(`aura-rpc-smoke-rr`, async MQT)는 붙지 못한다. NodePort `30422`를 닫는 것은 별도 변경이다.

**되돌리기:** 한 서비스는 `kubectl -n aura delete secret nats-tls.<이름>` 뒤 재시작(서버가 mixed일 때만). 서버를 평문으로 돌리려면 클라이언트 Secret을 먼저 모두 지우고 재시작한 다음 `deploy/k8s/base`를 적용한다.

`install-runtime.sh`는 실행 중인 NATS의 모드(라벨 `aura.swfactory.io/mtls`)를 유지한다. 전환 뒤 `kubectl apply -k deploy/k8s/base`를 직접 실행하면 평문으로 돌아가 인증서가 있는 클라이언트가 끊긴다.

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
| Overlay | `deploy/k8s/nats-mtls/` (mTLS만) · `deploy/k8s/nats-mtls-mixed/` (전환용, 평문도 허용) |
| ConfigMap | `aura-nats-mtls-conf-<해시>` · `nats.conf`+`mixed.conf`에서 생성 · `verify: true` |
| Secret | 위 「인증서」 |
| Monitor | `:8222` HTTP 유지 (KEDA `/jsz`; mTLS verify는 client port만) |

---

## 검증

```bash
bash deploy/scripts/check-nats-mtls-secrets.sh
node services/nats-tls/nats-tls.selftest.js
cargo test -p aura-nats -p aura-otel
bash deploy/scripts/smoke-nats-mtls.sh   # 스크립트 발급 인증서 + 로컬 nats-server(NATS_SERVER_BIN) · 클러스터 불필요
```

M3 성공 기준: **시크릿 평문 로그 없음** · resolve/채널은 mTLS 계약 · TTL≤60s + rotate 무효화 게이트 green.
