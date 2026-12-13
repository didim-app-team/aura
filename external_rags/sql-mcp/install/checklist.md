# sql-mcp 1-pod install checklist

- [ ] ns `sql-mcp` · GitHub Releases egress OK · arch aarch64 또는 x86_64
- [ ] `SQL_MCP_TARGET_DW_URL` 설정 후 `bash external_rags/sql-mcp/install/apply-engine.sh`
- [ ] Binary SHA = [`../docs/UPSTREAM.md`](../docs/UPSTREAM.md) 핀 · `replicas=1` · Host=`allowed_hosts`/`SQL_MCP_ALLOWED_HOSTS`
- [ ] `GET /health` → `{"ok":true}`
- [ ] `POST /mcp` `tools/list`에 `execute_sql` / `search_columns` 등 존재 (ClusterIP Host, sidecar 없음)
- [ ] `/api/meta`로 cube 등 시맨틱 문서 등록 (또는 UI)
- [ ] `node …/register/register.selftest.js` PASS
- [ ] Aura Admin MCP 등록(`sql-mcp-rag` · `entrypoint=aura:streamableHttp` · runtime=nodejs) + agent tools + egress ([`../register/`](../register/))
- [ ] 공유 `aura-mcp-invoke-rpc` + resolve stub · `aura.rpc.mcp.tool` PASS (RAG별 Function alias 금지)
- [ ] 턴 inject는 여전히 `aura.rpc.memory.recall`만
- [ ] stdio `--stdio`를 Aura `mcp_endpoint`로 등록하지 않음
