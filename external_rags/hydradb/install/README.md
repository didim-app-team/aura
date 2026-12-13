# HydraDB install on Aura RustFS (참고 · 제품 경로 아님)

**금지:** `bash deploy/scripts/apply-product.sh` · `deploy/k8s/` 편입.  
**적용 주체:** 랩/테넌트 클러스터 운영자.

업스트림: [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md).  
클라우드 docs v2 ≠ 이 설치: [`../docs/README.md`](../docs/README.md).

## 0. 전제

- ns `aura`에 RustFS (`deploy/k8s/rustfs`) + Secret `rustfs-root` 기동됨.
- Helm으로 업스트림 `charts/hydradb`를 쓸 수 있음(차트 클론 또는 OCI).

## 1. 버킷 `aura-hydradb`

`aura-content`(refs/bundles/archive)와 **버킷 분리**. 동일 RustFS 엔드포인트만 공유.

```bash
chmod +x external_rags/hydradb/install/bootstrap-bucket.sh
bash external_rags/hydradb/install/bootstrap-bucket.sh
```

결과: 버킷 `s3://aura-hydradb` · ns `hydradb` Secret `hydradb-rustfs-creds`.

## 2. Auth token Secret

```bash
kubectl create ns hydradb --dry-run=client -o yaml | kubectl apply -f -
# ≥32 characters
printf '%s' "$(openssl rand -base64 32)" | kubectl -n hydradb create secret generic hydradb-auth-token \
  --from-file=auth-token=/dev/stdin
```

## 3. graph-node + indexer (Helm)

업스트림 차트 디렉터리에서:

```bash
helm upgrade --install hydradb ./charts/hydradb \
  --namespace hydradb --create-namespace \
  --values external_rags/hydradb/install/values.rustfs.yaml \
  --atomic --timeout 15m
```

랩 실측 Service (release `hydradb`, `tls.public.enabled=false`):

| 역할 | Service | Port |
|------|---------|------|
| OpenCypher HTTP | `hydradb-https` | 8443 |
| Bolt | `hydradb` | 7687 |
| Admin ready | (차트 admin svc) | 9090 |

## 4. MCP Streamable HTTP bridge (랩 기본)

`ghcr.io/hydra-db/hydradb` 이미지에 **`hydradb-mcp` 바이너리가 없음**. 랩은 thin Node bridge:

```bash
chmod +x external_rags/hydradb/install/apply-mcp-bridge.sh
bash external_rags/hydradb/install/apply-mcp-bridge.sh
```

- 코드: [`mcp-bridge/server.js`](mcp-bridge/server.js) — tool **`graph_query`** → OpenCypher.
- Service: `hydradb-mcp.hydradb.svc.cluster.local:80` → container 8080.
- GRAPH_HTTP_URL 기본: `http://hydradb-https.hydradb.svc.cluster.local:8443`.

업스트림 바이너리가 이미지에 들어오면 [`mcp-deployment.example.yaml`](mcp-deployment.example.yaml)을 검토해 교체 가능.

## 5. 검증 (install)

### 5.1 graph-node ready

```bash
kubectl -n hydradb port-forward svc/<graph-admin-svc> 9090:9090 &
curl -fsS http://127.0.0.1:9090/readyz && echo READY
```

### 5.2 샘플 OpenCypher (HTTP)

```bash
TOKEN="$(kubectl -n hydradb get secret hydradb-auth-token -o jsonpath='{.data.auth-token}' | base64 -d)"
kubectl -n hydradb port-forward svc/hydradb-https 8443:8443 &
curl -fsS -X POST "http://127.0.0.1:8443/v1/graphs/default/query" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Graph-Namespace: aura-lab" \
  -H "Content-Type: application/json" \
  --data '{"cell_id":"cell-0","query":"CREATE (a {id: 1})-[:FOLLOWS]->(b {id: 2})"}'

curl -fsS -X POST "http://127.0.0.1:8443/v1/graphs/default/query" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Graph-Namespace: aura-lab" \
  -H "Content-Type: application/json" \
  --data '{"cell_id":"cell-0","query":"MATCH (a {id: 1})-[:FOLLOWS]->(b) RETURN b.id AS id"}'
```

`MATCH` `rows`에 `vertex_id` `2`이면 PASS. (단순 `RETURN 1`은 엔진이 아직 거부.)

### 5.3 MCP health + tools/call

```bash
# from a pod that can reach ClusterIP (e.g. aura-control-admin)
wget -qO- http://hydradb-mcp.hydradb.svc.cluster.local/health
# tools/call graph_query — same MATCH query as §5.2
```

Aura 등록은 [`../register/README.md`](../register/README.md).

## 6. unwind-bulk-load (참고 · 그래프 JSONL 적재)

nodes → edges 순 OpenCypher `UNWIND` 청크 로더(파이프라인 아님).  
상세·Commands: [`unwind-bulk-load/README.md`](unwind-bulk-load/README.md).

```bash
node external_rags/hydradb/install/unwind-bulk-load/load.selftest.js
```

체크리스트: [`checklist.md`](checklist.md).

## Teardown (랩)

```bash
kubectl delete -f external_rags/hydradb/install/mcp-bridge/k8s.yaml --ignore-not-found
helm uninstall hydradb -n hydradb || true
kubectl delete ns hydradb --ignore-not-found --wait=false
# 선택: RustFS 버킷 aura-hydradb 객체/버킷 정리 (aura-content와 혼용 금지)
# 랩에 옛 Function alias가 있으면: kubectl delete function aura-mcp-invoke-rpc-hydradb -n default --ignore-not-found
```

## 범용 values (비-RustFS)

타 S3/MinIO 등은 [`values.example.yaml`](values.example.yaml)을 복사해 endpoint·bucket만 바꾼다.
