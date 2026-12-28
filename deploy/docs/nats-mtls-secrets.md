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
4. **캐시** — 번들 입력 시크릿 조회(`services/secrets-resolver` `select-inputs`) TTL 최대 **60초**. 로테이션/revoke 시 `aura-control-admin`이 `aura.events.control.secrets.rotated`를 발행하고, mcp-invoke Function 4종이 Core로 구독해 프로세스 캐시를 무효화한다. 페이로드는 ref/id만.
5. **금지** — 시크릿 plaintext를 `AURA_EVENTS`·DLQ·`aura.stream.*` 프레임·OTel attribute에 기록.

로컬/M0 스모크는 `base/nats.yaml`(plaintext) 유지 가능. **출시·프로덕션**은 overlay `deploy/k8s/nats-mtls/`.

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

**이미 떠 있는 서비스에 처음 붙일 때**는 `nats-certs.sh wire <이름>`을 쓴다. `apply-ghcr-pin.sh`는 대부분의 서비스에서 이미지만 바꾸므로 이 연결이 들어가지 않고, 매니페스트를 직접 적용하면 거기 적힌 이전 이미지로 돌아간다. `wire`는 인증서 부분만 추가한다(그 서비스는 한 번 재시작). `aura-functions`는 `bash deploy/scripts/apply-runtime-envs.sh`로 붙인다 — Fission 풀 파드가 새로 뜨고, 그 뒤 Function 갱신과 응답 확인까지 한다.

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
5. 인증서를 쓰지 않는 개발용 스모크가 떠 있으면 지운다. 평문을 막으면 붙지 못하고 계속 재시도한다. 제품은 쓰지 않는다. (`NotFound`는 이미 없다는 뜻이다.)

   ```bash
   kubectl delete -k deploy/dev/k8s/sync-smoke
   ```

   ```bash
   kubectl delete -k deploy/dev/k8s/async-smoke
   ```

6. 평문에 의존하는 것이 없는지 확인한다. 읽기만 한다. `NOT READY`가 하나라도 있으면 실패하고, 이때는 다음으로 가지 않는다.

   ```bash
   bash deploy/scripts/nats-certs.sh status --require-tls
   ```

   | 확인하는 것 | 놓치지 않으려는 것 |
   |-------------|--------------------|
   | 모든 이름의 인증서가 있고 만료되지 않음 | 지금 떠 있지 않은 CronJob |
   | 지금 평문 접속 0 | 상시 서비스 · 사람이 켜 둔 CLI |
   | 마지막 인증서를 발급한 뒤 평문으로 붙었다 끊긴 접속 0 | 잠깐 뜨는 Job·스크립트 |
   | NATS 주소가 있는데 인증서 설정이 없는 워크로드 0 | 0대로 줄어 있는 Deployment |
   | 인증서보다 먼저 시작한 파드 0 | 재시작을 빠뜨린 파드 |

   끊긴 접속 기록은 NATS가 재시작하면 지워지고 최근 10,000건까지만 남는다. 매일 도는 CronJob까지 보려면 마지막 인증서를 발급하고 하루 뒤에 확인한다.
7. 바깥 포트를 닫는다. Service만 바뀌고 **NATS는 재시작하지 않는다.** 먼저 `diff`에 Service만 나오는지 본다(StatefulSet이 나오면 재시작된다).

   ```bash
   kubectl diff -k deploy/k8s/nats-mtls-mixed
   ```

   ```bash
   kubectl apply -k deploy/k8s/nats-mtls-mixed
   ```

   앞 단계를 기다리지 않아도 되므로 먼저 해도 된다. 8의 매니페스트에도 들어 있어, 건너뛰면 8에서 함께 닫힌다.
8. 평문을 막는다. **NATS가 재시작한다.**

   ```bash
   kubectl apply -k deploy/k8s/nats-mtls
   ```

   ```bash
   kubectl -n aura rollout status sts/nats --timeout=120s
   ```

9. 확인한다. 6의 명령이 다시 통과하고, 인증서 없는 접속은 거절되고, 대화 한 번이 끝까지 간다.

   ```bash
   kubectl -n aura run nats-plain-check --rm -i --restart=Never --image=natsio/nats-box:0.19.0 --command -- nats -s nats://nats.aura.svc.cluster.local:4222 rtt
   ```

   이 명령은 **실패해야** 정상이다.

### 재시작하는 동안

NATS는 1대라 재시작하면 모든 연결이 끊긴다. 볼륨과 이미지가 그대로면 새 파드가 준비되고 클라이언트가 다시 붙기까지 보통 5초 안팎이다. 새 파드가 뜨지 못하면(설정·인증서 오류) 되돌릴 때까지 계속 끊긴다.

| 대상 | 끊긴 동안 |
|------|-----------|
| 새 대화 | Gateway가 503 `nats_unavailable`로 답하고, 다시 붙으면 받는다 |
| 진행 중인 대화 | 답의 일부가 빠지거나 실패로 끝날 수 있다. `aura.stream.*`은 저장하지 않아 다시 오지 않고, 그 순간의 도구 호출·조회는 실패한다. 이미 실행된 도구는 되돌리지 않는다 |
| 대기 중인 task·이벤트·DLQ | JetStream 볼륨에 있어 남는다 |
| CronJob | 그때 돌고 있으면 이벤트 발행이 실패할 수 있다. 매시 20분과 00:00 UTC를 피한다 |

얼마나 오래 끊겨도 NATS가 돌아오면 클라이언트가 스스로 다시 붙는다. 다시 띄울 필요가 없다. 끊긴 동안 agent·mcp Function과 `aura-control-admin`은 요청을 쌓아 두지 않고 5초 안에 `nats_unavailable`로 끝내므로, 도구 호출이 나중에 뒤늦게 실행되지 않는다 — [`services/nats-tls/DESIGN.md`](../../services/nats-tls/DESIGN.md).

### 되돌리기

| 단계 | 방법 | NATS 재시작 |
|------|------|-------------|
| 4 인증서 | `kubectl -n aura delete secret nats-tls.<이름>` 뒤 그 서비스 재시작. 서버가 평문도 받을 때만 | 없음 |
| 5 스모크 | `bash deploy/scripts/apply-split-deploy.sh`. 서버가 평문도 받을 때만 | 없음 |
| 7 포트 | 다시 열지 않는다. 바깥에서 볼 일이 있으면 아래 port-forward | 없음 |
| 8 차단 | `kubectl apply -k deploy/k8s/nats-mtls-mixed` — 인증서가 있는 클라이언트는 그대로 두고 평문도 다시 받는다 | 있음 |
| 3 서버 | 클라이언트 Secret을 모두 지우고 재시작한 다음 `deploy/k8s/base` 적용 | 있음 |

### 다시 적용할 때

- `install-runtime.sh`는 떠 있는 NATS의 모드(라벨 `aura.swfactory.io/mtls`)를 유지한다. NATS가 지워졌어도 서버 인증서 Secret이 있으면 mTLS만 받는 설정으로 띄운다.
- `apply-product.sh`·`apply-ghcr-pin.sh`는 NATS 서버를 건드리지 않는다.
- 차단한 뒤 `deploy/k8s/base`나 `nats-mtls-mixed`를 직접 적용하지 않는다. `base`는 평문 서버라 인증서가 있는 클라이언트가 모두 끊기고, `nats-mtls-mixed`는 평문을 다시 받는다.

## 클러스터 밖에서 접속

Service는 `ClusterIP`다. 세 설정(`base`·`nats-mtls-mixed`·`nats-mtls`) 모두 바깥 포트를 열지 않고, `check-nats-mtls-secrets.sh`가 확인한다. 개발에 필요하면 그때만 연결한다. 서버 인증서에 `localhost`가 있어 mTLS로도 붙는다.

```bash
kubectl -n aura port-forward svc/nats 4222
```

## 모니터링 포트 8222

인증이 없다. 접속한 클라이언트의 주소와 구독 subject(`run_id` 포함), 스트림·consumer 상태가 보인다. 메시지 내용은 보이지 않고 설정을 바꿀 수도 없다.

| 누가 | 접근 |
|------|------|
| KEDA operator (`/jsz`) · kubelet (`/healthz`) | 필요함 |
| `nats-certs.sh status` | Kubernetes API를 거친다(파드 proxy 권한 필요) |
| `default`의 파드(테넌트 번들) | `aura-sandbox-egress`가 막는다 |
| 그 밖의 namespace의 파드 | 막는 정책이 없다. NATS 파드에 KEDA만 허용하는 Ingress NetworkPolicy를 두는 것은 별도 작업이다 |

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
bash deploy/scripts/smoke-nats-mtls.sh   # 인증서 없으면 거절 · 있으면 접속 · 차단 직전 점검 · 로컬 nats-server(NATS_SERVER_BIN) · 클러스터 불필요
```

M3 성공 기준: **시크릿 평문 로그 없음** · resolve/채널은 mTLS 계약 · TTL≤60s + rotate 무효화 게이트 green.
