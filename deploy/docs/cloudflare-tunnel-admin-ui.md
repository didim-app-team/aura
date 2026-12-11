# Cloudflare Tunnel → Admin UI / Chat UI (lab)

계약: Admin/Chat bake [`admin-ui.md`](admin-ui.md) · [`chat-ui.md`](chat-ui.md) · AuthN [`chat-authn-edge.md`](chat-authn-edge.md).  
매니페스트: [`../k8s/cloudflared/`](../k8s/cloudflared/).  
업스트림: [Cloudflare Tunnel · Kubernetes](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/deployment-guides/kubernetes/).

**이 문서 범위:** Mac Mini/랩 클러스터에서 **remotely-managed Cloudflare Tunnel**로 `aura-admin-ui`를 외부 HTTPS 호스트에 붙이는 런북 · `cloudflared` in-cluster · (권장) Access 게이트.  
**Non-goals:** `apply-product.sh` 기본 경로 · Quick Tunnel · 공인 Ingress/NodePort 노출 · Workers 정적 호스팅 · oauth2-proxy IdP 설정 · NATS/PG 외부 노출 · Access를 Aura Principal 대체.

---

## 경계

| 항목 | 값 |
|------|-----|
| Origin | `http://aura-admin-ui.aura.svc.cluster.local:8080` (ClusterIP only) |
| 경로 | `/` Admin · `/chat/` Chat · `/auth/` · `/v1/` · `/agent/` (SSE/WS) |
| Connector | `cloudflare/cloudflared:2026.12.0` · ns `aura` · **lab replicas=1** (HA 시 고정 2, autoscaling 금지) |
| 관리 | Dashboard remotely-managed tunnel · token Secret `aura-cloudflared-tunnel` |
| 제품 apply | **opt-in** — `apply-cloudflared.sh` only (`apply-product.sh` 비포함) |
| AuthN | Access(엣지 게이트, 권장) **+** Aura `local`/`oidc` (Principal) — Access ≠ Principal |

**공인 IP·방화벽 inbound·LoadBalancer/NodePort로 admin-ui를 열지 않는다.** Tunnel outbound(주로 `7844`)만.

---

## 전제

1. Cloudflare 계정 + **존(도메인)** DNS가 Cloudflare에 있음.
2. 클러스터에 `aura-admin-ui` Ready.
3. 노드/파드가 Cloudflare 엣지로 outbound 가능([connectivity pre-checks](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/connectivity-prechecks/)).
4. 외부 노출 시 `AURA_AUTHN_BYPASS` **off**.

---

## 절차

### 1. Tunnel 생성 (Dashboard)

1. Cloudflare One / Zero Trust → **Networks → Tunnels** → Create.
2. 이름 예: `aura-lab-admin-ui`.
3. Connector 설치 안내에서 **Docker** 선택 → 명령의 **token**만 복사 (`eyJ…`). 호스트에 Docker로 돌리지 않음.

### 2. Secret + Deployment (클러스터)

```bash
export CLOUDFLARE_TUNNEL_TOKEN='eyJ…'   # Dashboard token · git 금지
bash deploy/scripts/apply-cloudflared.sh
```

스크립트는 Secret `aura-cloudflared-tunnel`을 upsert한 뒤 `kubectl apply -k deploy/k8s/cloudflared` 한다.  
토큰이 이미 있으면 `CLOUDFLARE_TUNNEL_TOKEN` 생략 가능.

수동:

```bash
kubectl -n aura create secret generic aura-cloudflared-tunnel \
  --from-literal=token="$CLOUDFLARE_TUNNEL_TOKEN" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -k deploy/k8s/cloudflared
kubectl -n aura rollout status deploy/aura-cloudflared --timeout=120s
kubectl -n aura logs -l app.kubernetes.io/name=aura-cloudflared --tail=50
```

Ready = metrics `/ready` 200 · 로그에 tunnel 연결.

### 3. Public hostname (Dashboard)

Tunnel → **Routes → Published application**:

| 필드 | 값 |
|------|-----|
| Hostname | 예: `aura.example.com` (존에 속한 FQDN) |
| Path | `*` 또는 비움 (전체 path) |
| Service | `http://aura-admin-ui.aura.svc.cluster.local:8080` |
| 짧은 이름만 쓸 때 | 동일 ns면 `http://aura-admin-ui:8080` 가능 |

DNS CNAME은 Dashboard가 존에 자동 생성하거나 `<tunnel-id>.cfargotunnel.com`으로 수동 연결.

### 4. Access (권장)

Hostname이 공개되면 누구든 SPA에 도달한다. **Access Application**을 같은 hostname에 붙인다 (Free ~50 seats).

- Policy: 허용 이메일/그룹 allowlist.
- Protect with Access / tunnel token validation 권장.
- 앱 로그인(`POST /auth/login` 등)은 그대로 — Access는 엣지 게이트, Aura JWT는 Principal.

스크립트·curl은 Access **Service Token** 헤더가 필요할 수 있다.

### 5. 검증

```bash
bash deploy/scripts/check-cloudflare-tunnel-admin-ui.sh
curl -fsS "https://<hostname>/healthz"    # Access 있으면 브라우저/토큰 후
# Admin: https://<hostname>/
# Chat:  https://<hostname>/chat/
```

Chat WS/SSE: Cloudflare는 WebSocket·SSE 지원. 유휴 끊김·엣지 재시작 시 UI `after_seq` 재연결에 의존. Network → WebSockets On.

OIDC 모드면 oauth2-proxy redirect / 공개 URL을 이 hostname에 맞춘다.

---

## 롤백

```bash
kubectl -n aura delete deploy/aura-cloudflared --ignore-not-found
# Secret 유지 또는: kubectl -n aura delete secret aura-cloudflared-tunnel
```

Dashboard에서 Public hostname route 제거 · DNS CNAME 삭제.

---

## 핀

| 항목 | 값 |
|------|-----|
| 이미지 | `cloudflare/cloudflared:2026.12.0` (`--no-autoupdate`) |
| Secret | `aura-cloudflared-tunnel` key `token` |
| 예제 YAML | [`secret.example.yaml`](../k8s/cloudflared/secret.example.yaml) (apply 금지 · 실토큰 커밋 금지) |

---

## 검증 (정적 게이트)

```bash
bash deploy/scripts/check-cloudflare-tunnel-admin-ui.sh
```

PASS = 문서·매니페스트·AGENTS 표·origin 서비스명·이미지 핀·Secret 예시 placeholder 일치. live Tunnel/DNS = 수동.
