# PuppyGraph install (참고 · 제품 경로 아님)

**금지:** `bash deploy/scripts/apply-product.sh` · `deploy/k8s/` 편입.  
**적용 주체:** 랩/테넌트 클러스터 운영자.  
**에디션:** Developer · **replicas=1** · 동시 데이터소스 ≤2.

업스트림: [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md).

## 0. 전제

- 노드에 가용 RAM **≥8Gi** (업스트림 최소).
- 데이터소스 JDBC 등은 PuppyGraph 파드에서 **라우팅 가능**해야 한다(`localhost` 금지 · 클러스터 DNS / 외부 FQDN).
- 공식 `@puppygraph/mcp-server`(stdio)는 Aura에 등록하지 않는다.

## 1. Engine (1-pod)

```bash
export PUPPYGRAPH_PASSWORD='…'   # change from puppygraph123
chmod +x external_rags/puppygraph/install/apply-engine.sh
bash external_rags/puppygraph/install/apply-engine.sh
```

결과:

| 역할 | Service | Port |
|------|---------|------|
| Web UI / REST / `/submitCypher` / `/readyz` | `puppygraph` | 8081 |
| Gremlin | `puppygraph` | 8182 |
| Bolt (openCypher) | `puppygraph` | 7687 |

스키마·카탈로그는 UI(`:8081`) 또는 업스트림 절차로 구성한다. 이 팩은 엔진+MCP만 붙인다.

## 2. MCP Streamable HTTP bridge

```bash
chmod +x external_rags/puppygraph/install/apply-mcp-bridge.sh
bash external_rags/puppygraph/install/apply-mcp-bridge.sh
```

- 코드: [`mcp-bridge/server.js`](mcp-bridge/server.js) — tool **`puppygraph_query`** → `POST /submitCypher`.
- 기본 `PUPPYGRAPH_READ_ONLY=true` (write Cypher 거부).
- Service: `puppygraph-mcp.puppygraph.svc.cluster.local:80` → container 8080.

## 3. 검증 (install)

```bash
# bridge unit (no cluster)
node external_rags/puppygraph/install/mcp-bridge/server.selftest.js

# engine ready
kubectl -n puppygraph port-forward svc/puppygraph 8081:8081 &
curl -fsS http://127.0.0.1:8081/readyz && echo READY

# Cypher via REST (basic auth)
curl -fsS -u "$PUPPYGRAPH_USERNAME:$PUPPYGRAPH_PASSWORD" \
  -H 'Content-Type: application/json' \
  -d '{"query":"MATCH (n) RETURN count(n) AS c"}' \
  http://127.0.0.1:8081/submitCypher
```

Aura 등록: [`../register/`](../register/). 체크리스트: [`checklist.md`](checklist.md).
