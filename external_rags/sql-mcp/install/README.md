# sql-mcp install (참고 · 제품 경로 아님)

**금지:** `bash deploy/scripts/apply-product.sh` · `deploy/k8s/` 편입.  
**적용 주체:** 랩/테넌트 클러스터 운영자.  
**에디션:** Release `current` linux 바이너리 · **replicas=1**.

업스트림: [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md).  
업스트림 로컬 이미지 경로(`deploy/Dockerfile` → `sql-mcp:local`)는 참고만 — 이 팩 기본은 **GitHub Release 바이너리**.

## 0. 전제

- 클러스터가 GitHub Releases에 나가 `sql-mcp-x86_64-unknown-linux-gnu`를 받을 수 있음(initContainer).
- 노드 arch = **amd64** (릴리스 linux 에셋이 x86_64).
- DW Postgres DSN을 Secret으로 주입 (`SQL_MCP_TARGET_DW_URL`).
- 시맨틱 메타 등록은 기동 후 HTTP `/api/meta`(또는 UI `/ui`) — 이 팩은 엔진+MCP만.

## 1. Engine (1-pod)

```bash
export SQL_MCP_TARGET_DW_URL='postgres://USER:PASS@HOST:5432/DB'
chmod +x external_rags/sql-mcp/install/apply-engine.sh
bash external_rags/sql-mcp/install/apply-engine.sh
```

결과:

| 역할 | Service | Port |
|------|---------|------|
| MCP `POST /mcp` · `/health` · `/api` · `/ui` | `sql-mcp` | 8080 |

설정: [`config.toml`](config.toml) → ConfigMap `sql-mcp-config`.  
시맨틱 DB: 파드 `emptyDir` `/data/semantic.db` (랩; 영속은 PVC로 교체).

## 2. 검증 (install)

```bash
node external_rags/sql-mcp/register/register.selftest.js

kubectl -n sql-mcp port-forward svc/sql-mcp 8080:8080 &
curl -fsS http://127.0.0.1:8080/health

# MCP tools/list (일반 HTTP JSON)
curl -fsS -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  http://127.0.0.1:8080/mcp
```

메타 등록 후 Aura 등록: [`../register/`](../register/). 체크리스트: [`checklist.md`](checklist.md).
