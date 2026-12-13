# HydraDB + RustFS install checklist

- [x] RustFS (ns `aura`) Ready · `rustfs-root` 존재
- [x] `bash external_rags/hydradb/install/bootstrap-bucket.sh` → `aura-hydradb` · `hydradb-rustfs-creds`
- [x] `hydradb-auth-token` (≥32 chars) in ns `hydradb`
- [x] Helm apply with [`values.rustfs.yaml`](values.rustfs.yaml) — **not** `apply-product`
- [x] Image tag = [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md) 핀 (`0.5.0`)
- [x] `graph-node` `/readyz` OK
- [x] OpenCypher CREATE/MATCH round-trip (HTTP) PASS
- [x] `s3://aura-hydradb`에 WAL/SST 객체 존재 (aura-content와 혼용 없음)
- [x] [`apply-mcp-bridge.sh`](apply-mcp-bridge.sh) · `/health` OK · tool=`graph_query`
- [x] Aura Admin MCP 등록(`hydradb-rag`) + agent tools + egress host ([`../register/`](../register/))
- [x] 공유 `aura-mcp-invoke-rpc` + resolve stub · `aura.rpc.mcp.tool` PASS (RAG별 Function alias 금지 · 구 `aura-mcp-invoke-rpc-hydradb` 폐기)
- [x] 턴 inject는 여전히 `aura.rpc.memory.recall`만 (Hydra로 대체하지 않음)
- [x] Lab teardown (2026-12-08): helm/bridge/Function/ns `hydradb` 제거 — sql-mcp로 교체 운용
- [ ] `node …/unwind-bulk-load/load.selftest.js` PASS (참고 로더; live 적재는 선택)
